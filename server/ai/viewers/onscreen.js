/**
 * AI viewers: on-screen OCR cue tracking. Only an eligible broadcast and a trusted
 * non-retaining reader may supply a frame. Re-read the owner and broadcast facts
 * before capture, before sending and before exposing a cue, and discard old work on
 * consent changes, forget or clear. Missing lines need repeated valid evidence.
 *
 * Vision's authenticated ephemeral OCR socket opens before capture. Only its own
 * nonce-bound ready frame can authorize that one connection to receive an image;
 * ordinary Vision HTTP responses or another socket's result cannot authorize it.
 */
'use strict';

const { createOnscreenOcr } = require('./ocr-ephemeral');

const OCR_MAX_LINES = 8;
const OCR_MAX_CHARS = 240;
const OCR_MAX_STREAMS = 200;
const OCR_MAX_IMAGE_DATA = 8 * 1024 * 1024;   // data: URL string cap (the frame capture caps bytes far lower)
const OCR_MIN_CONFIDENCE = 25;               // Tesseract mean word confidence 0..100; below this it is noise
const OCR_RECENT_TTL_MS = 5 * 60 * 1000;      // recently seen line keys per stream expire after 5 minutes
const OCR_RECENT_MAX_LINES = 50;              // and the recent-seen map per stream stays bounded
const OCR_SUSTAINED_MISSES = 2;              // consecutive valid reads missing a line before removal is accepted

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

function asRecord(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function isFalseFlag(v) { return v === false || v === 0 || v === '0' || v === 'false'; }
function isTrueFlag(v) { return v === true || v === 1 || v === '1' || v === 'true'; }
function validId(v) { return (typeof v === 'bigint' || typeof v === 'string' || Number.isSafeInteger(v)) && /^[1-9]\d*$/.test(String(v)); }

function confidenceOf(raw) {
    if (raw == null) return null;
    const valid = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()));
    const n = valid ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

/** Only ephemeral, local Vision replies are evidence; a blank must be explicitly confirmed. */
function parseOcrResponse(body, { minConfidence = OCR_MIN_CONFIDENCE } = {}) {
    if (!asRecord(body) || body.id !== null || body.retained !== false) return null;
    if (body.engine !== 'local' || body.cost_usd !== 0) return null;
    if (body.ok !== undefined && body.ok !== true) return null;
    if (typeof body.text !== 'string') return null;
    if (body.blank !== undefined && typeof body.blank !== 'boolean') return null;
    if (body.empty !== undefined && typeof body.empty !== 'boolean') return null;
    const answer = asRecord(body.answer);
    if (!answer || (answer.engine !== undefined && answer.engine !== 'local')) return null;
    const top = confidenceOf(body.confidence);
    const nested = confidenceOf(answer.confidence);
    if (top === undefined || nested === undefined || (top != null && nested != null && top !== nested)) return null;
    if (answer.words !== undefined && !Array.isArray(answer.words)) return null;
    const confidence = top ?? nested;
    const hasText = /\S/.test(body.text);
    if (!hasText) {
        if (body.blank !== true || body.empty !== true || confidence !== 0 || !Array.isArray(answer.words) || answer.words.length) return null;
        return { text: '', lines: [], confidence, skipped: false, blank: true };
    }
    if (body.blank === true || body.empty === true) return null;
    const text = clip(body.text, OCR_MAX_CHARS);
    const lines = normalizeLines(body.text);
    const skipped = !lines.length || (confidence != null && confidence < minConfidence);
    return { text, lines: skipped ? [] : lines, confidence, skipped, blank: false };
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
        if (stream.managed_kind === 'agent') return stream.agent_visibility === 'public' ? 'public' : 'unknown';
        return 'nonpublic';
    }
    return explicitPublic ? 'public' : 'unknown';
}

function isPublicStream(stream) {
    return classifyPublicVisibility(stream) === 'public';
}

/** Legacy opt-in meant a fresh frame only when the streamer addresses chat. */
function allowsFreshCapture(stream, { addressed = false } = {}) {
    if (!asRecord(stream)) return false;
    const policy = stream.vision_policy !== undefined ? stream.vision_policy
        : (isTrueFlag(stream.vision_enabled) ? 'when_addressed' : 'off');
    return policy === 'periodic' || (policy === 'when_addressed' && addressed === true);
}

function isEligibleStream(stream, request) {
    if (!asRecord(stream) || !validId(stream.id) || !validId(stream.user_id)) return false;
    if (!isTrueFlag(stream.is_live) || stream.ended_at || !isTrueFlag(stream.ai_viewers_enabled)) return false;
    if (stream.global_enabled != null && !isTrueFlag(stream.global_enabled)) return false;
    if (!isPublicStream(stream) || !allowsFreshCapture(stream, request)) return false;
    if (stream.curtain_up != null && !isFalseFlag(stream.curtain_up)) return false;
    if (stream.managed_kind === 'agent' && (stream.agent_state !== 'live' || !isFalseFlag(stream.curtain_up))) return false;
    if (stream.slots !== undefined && !asRecord(stream.slots)) return false;
    const slot = stream.managed_stream_id != null && stream.slots
        ? stream.slots[String(stream.managed_stream_id)] : undefined;
    if (slot !== undefined && slot !== true) return false;
    return stream.paused === undefined || stream.paused === false;
}

function readSettings(raw) {
    if (raw == null || raw === '') return {};
    try { return asRecord(typeof raw === 'string' ? JSON.parse(raw) : raw); }
    catch { return null; }
}

/**
 * Read current source, consent, kill switch and curtain in one database snapshot at every use.
 * Compare durable local privacy and consent generations through each in-flight sample. An optional
 * event publisher is not a privacy authority. Only observed, currently published native media can be captured.
 */
async function loadCurrentStream(stream) {
    const db = require('../../db/database');
    const row = await db.get(`SELECT s.id, s.user_id, s.is_live, s.ended_at, s.protocol, s.managed_stream_id,
            s.started_at, s.media_seen_at,
            CASE WHEN s.managed_stream_id IS NULL THEN 'normal' ELSE ms.kind END AS managed_kind,
            CASE WHEN s.managed_stream_id IS NULL THEN u.stream_key ELSE ms.stream_key END AS publication_key,
            a.visibility AS agent_visibility, a.state AS agent_state, a.curtain_up,
            a.ocr_privacy_generation::text AS privacy_generation,
            cfg.enabled AS ai_viewers_enabled, cfg.vision_enabled, cfg.settings_json, cfg.xmin::text AS consent_version,
            defaults.value AS default_settings_json, defaults.xmin::text AS defaults_version,
            master.value AS global_enabled, master.xmin::text AS global_version
        FROM streams s
        JOIN users u ON u.id = s.user_id AND u.is_banned = 0 AND u.deleted_at IS NULL
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id AND ms.user_id = s.user_id
        LEFT JOIN agent_streams a ON a.managed_stream_id = ms.id
        LEFT JOIN channel_ai_config cfg ON cfg.user_id = s.user_id
        LEFT JOIN site_settings defaults ON defaults.key = 'ai_viewers_default_settings_json'
        LEFT JOIN site_settings master ON master.key = 'ai_viewers_enabled'
        WHERE s.id = ? AND s.media_seen_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM stream_openre_reservations r
            WHERE r.stream_id = s.id AND r.published_at IS NULL)`, [stream.id]);
    if (!row || !row.managed_kind) return null;
    const saved = readSettings(row.settings_json);
    const defaults = readSettings(row.default_settings_json);
    if (!saved || !defaults) return null;
    const runtime = saved.runtime ?? defaults.runtime;
    if (runtime !== undefined && !asRecord(runtime)) return null;
    return { ...row, agent_visibility: row.managed_kind === 'agent' ? row.agent_visibility : undefined,
        // Only the owner's saved selection or explicit legacy opt-in permits capture.
        vision_policy: saved.vision_policy, slots: saved.slots ?? defaults.slots, paused: runtime?.paused };
}

function createOnscreenTracker({
    ocr = null, visionUrl = null, captureFrame = null, now = () => Date.now(), maxStreams = OCR_MAX_STREAMS,
    sustainedMisses = OCR_SUSTAINED_MISSES, resolveStream = loadCurrentStream, revalidate = null,
} = {}) {
    const reader = ocr || createOnscreenOcr({ visionUrl });
    const streams = new Map();    // String(streamId) → { key, lines, at, missing: Map(lineKey → consecutive misses) }
    const inflight = new Map();   // String(streamId) → abortable token (one sample at a time per stream)
    const recentSeen = new Map(); // String(streamId) → bounded last-seen keys
    const limit = Math.max(1, Math.min(1000, Number(maxStreams) || OCR_MAX_STREAMS));
    const rawMisses = Math.trunc(Number(sustainedMisses));
    const missThreshold = Number.isFinite(rawMisses) ? Math.max(1, Math.min(10, rawMisses)) : OCR_SUSTAINED_MISSES;

    function enabled() {
        try {
            return typeof reader.open === 'function'
                && (typeof reader.enabled !== 'function' || reader.enabled() === true);
        } catch { return false; }
    }

    async function capture(stream, gate) {
        try {
            const fn = captureFrame || require('../stream-vision').captureFrame;
            return await fn(stream, gate);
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

    function sample(stream, { addressed = false } = {}) {
        if (!asRecord(stream) || !validId(stream.id) || !enabled()) return Promise.resolve(null);
        const requestedId = stream.id;
        const id = String(requestedId);
        const callerOwner = stream.user_id == null ? null : String(stream.user_id);
        if (inflight.has(id)) return Promise.resolve(null);
        const token = new AbortController();
        inflight.set(id, token);
        let permissionKey;
        let publicationIsCurrent = null;
        const owns = () => inflight.get(id) === token && !token.signal.aborted;
        const sourceCurrent = () => {
            try { return !publicationIsCurrent || publicationIsCurrent() === true; }
            catch { return false; }
        };
        const authKey = (r) => JSON.stringify([r.user_id, r.protocol, r.managed_stream_id, r.managed_kind, r.publication_key,
            r.started_at, r.media_seen_at, r.privacy_generation,
            r.vision_policy, r.vision_enabled, r.consent_version, r.defaults_version, r.global_version].map(v => v == null ? null : String(v)));
        const currentAt = async (phase) => {
            if (!owns()) return null;
            let row;
            try {
                // An optional in-process guard can refuse, never override the row's ownership or privacy.
                const allow = !revalidate || (await revalidate({ id, user_id: callerOwner }, { phase, signal: token.signal })) === true;
                if (allow && owns()) row = await resolveStream({ id }, { phase });
            } catch { row = null; }
            if (!owns()) return null;
            if (!isEligibleStream(row, { addressed }) || String(row.id) !== id || !sourceCurrent()
                || (callerOwner != null && String(row.user_id) !== callerOwner)
                || (permissionKey && authKey(row) !== permissionKey)) {
                clearStream(id);
                return null;
            }
            if (!permissionKey) permissionKey = authKey(row);
            return row;
        };
        const work = (async () => {
            let session = null;
            try {
                if (!await currentAt('initial') || !owns()) return null;
                try { session = await reader.open({ signal: token.signal }); } catch { /* Vision unavailable */ }
                // Revalidate even if the socket refused us: a simultaneous revocation clears any old cue.
                const source = await currentAt('before-capture');
                if (!source || !session || !owns() || session.signal?.aborted) return null;
                const { user_id, protocol, managed_stream_id, publication_key, managed_kind } = source;
                const image = await capture({ id: source.id, user_id, protocol, managed_stream_id, publication_key, managed_kind }, {
                    signal: session.signal || token.signal,
                    bindPublication(check) {
                        if (!owns() || publicationIsCurrent || typeof check !== 'function') return false;
                        publicationIsCurrent = check;
                        return sourceCurrent();
                    },
                    beforeCapture: async () => !session.signal?.aborted && !!await currentAt('capture-source'),
                });
                if (!owns() || typeof image !== 'string' || image.length > OCR_MAX_IMAGE_DATA
                    || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/i.test(image)) {
                    await currentAt('before-upload');
                    return null;
                }
                let raw = null;
                try {
                    raw = await session.sendFrame(image, {
                        stillEligible: async (signal) => !signal?.aborted && !!await currentAt('before-upload') && owns(),
                    });
                } catch { /* not a valid read */ }
                if (!owns() || !await currentAt('before-emission') || !owns()) return null;
                const result = parseOcrResponse(raw);
                if (!result || result.skipped) return null;
                const lines = result.lines; // a genuine blank counts as one miss for each previous line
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
                return { source: 'vision', kind: 'ocr', streamId: typeof requestedId === 'bigint' ? id : requestedId, at, text, ocr: added.map((line) => clip(line, 80)), visualChange: true };
            } catch { return null; } finally {
                try { session?.close(); } catch { /* never strand the captured stream slot */ }
                if (inflight.get(id) === token) inflight.delete(id);
            }
        })();
        return work;
    }

    return {
        enabled,
        sample,
        forget(streamId) {
            const id = String(streamId);
            inflight.get(id)?.abort();
            inflight.delete(id);
            clearStream(id);
        },
        clear() {
            for (const token of inflight.values()) token.abort();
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
    OCR_MAX_LINES, OCR_MAX_CHARS, OCR_MAX_STREAMS, OCR_MIN_CONFIDENCE, OCR_SUSTAINED_MISSES,
};
