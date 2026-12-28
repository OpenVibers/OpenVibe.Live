'use strict';
/**
 * OpenVibe.Live — a finished recording part's stills become its recording's
 * hover pictures in OpenVibe.Media.
 *
 * live-dvr-frames.js keeps a still about every 40 s of a running stream as
 * sheets of 12 tiles (160 px) for the live seek bar, and drops them after the
 * stream. Media answers a recording's hover pictures from its `sprite`
 * variant and otherwise decodes the recording again to make one. When a
 * recording part ends, this hands the part's sheets and their layout to Media
 * for that recording (media-client.js uploadVodSprite, Live's own app and
 * service credentials), so Media needs no decode.
 *
 *   - Off unless LIVE_STILLS_TO_MEDIA=1, and off under LIVE_DRILL.
 *   - Nothing about the stream's end waits for it: partEnded() only queues.
 *     The part's sheets are read into memory at once (a new part's first
 *     still deletes the old part's files), then sent after a short wait.
 *   - A refusal that may pass (Media down, slow, busy, or the recording not
 *     finished yet: 0, 408, 409, 425, 429, 5xx) is tried again a few times,
 *     then forgotten; any other refusal is forgotten at once. Media then makes
 *     its own pictures, as it does without this.
 *   - Every recording the same way, private and unlisted ones too: the
 *     pictures take the recording's own access in Media, and Live never
 *     serves them from there.
 *   - Only stills that cover the whole part go: no gap wider than maxGapMs
 *     from its start, between two stills, or before its end. The thumbnail
 *     takes no still while nobody watches, the frames keep at most a few
 *     hours of sheets and none after 12 h, and the total cap drops old
 *     sheets: a part with such a hole is not sent, so Media makes its own
 *     pictures of the whole recording instead of keeping a part of them.
 *   - Bounded: at most maxPending parts held, at most maxBytes each.
 */
const drill = require('../drill');

const config = {
    delaysMs: [15000, 60000, 5 * 60000, 15 * 60000],   // the first try, then each retry; after the last, forgotten
    maxRetryAfterMs: 30 * 60000,
    maxPending: 16,
    maxBytes: 8 * 1024 * 1024,
    maxGapMs: 2 * 60000,   // the widest hole the stills may leave (live-dvr-frames' widest still spacing)
};

const TEMPORARY = new Set([0, 408, 409, 425, 429, 500, 502, 503, 504]);
const pending = new Map();   // vodId → { timer }

function enabled() {
    return process.env.LIVE_STILLS_TO_MEDIA === '1' && !drill.enabled;
}

/** Whether the stills reach over the whole part: every hole, the first and the last one too, within maxGapMs. */
function covers(sheets, durationMs) {
    const ats = sheets.flatMap((s) => s.tiles.map((t) => Number(t.at_ms))).sort((a, b) => a - b);
    if (!ats.length || !ats.every(Number.isFinite) || !(durationMs > 0)) return false;
    let prev = 0;
    for (const at of ats.concat(durationMs)) {
        if (at - prev > config.maxGapMs) return false;
        prev = at;
    }
    return true;
}

function forget(vodId) {
    const p = pending.get(vodId);
    if (p && p.timer) clearTimeout(p.timer);
    pending.delete(vodId);
}

/**
 * A recording part ended: queue its sheets for Media. Returns the promise of
 * the read (tests wait on it), or null when there is nothing to do. Never
 * throws and never rejects.
 */
function partEnded(streamId, vodId, { endedAt = Date.now(), deps = {} } = {}) {
    if (!enabled()) return null;
    const id = String(vodId == null ? '' : vodId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || pending.has(id)) return null;
    const entry = { timer: null };
    pending.set(id, entry);
    let read;
    try { read = (deps.frames || require('./live-dvr-frames')).partSheets(streamId, id); } catch { read = Promise.resolve(null); }
    return Promise.resolve(read).then((part) => {
        if (pending.get(id) !== entry) return;
        const sheets = part && Array.isArray(part.sheets) ? part.sheets : [];
        const bytes = sheets.reduce((n, s) => n + s.bytes.length, 0);
        if (!sheets.length || bytes > config.maxBytes) return forget(id);
        const durationMs = Math.max(0, Math.floor(endedAt - part.partStartMs));
        if (!covers(sheets, durationMs)) return forget(id);
        const job = {
            layout: {
                version: 1,
                tile_w: sheets[0].tile_w,
                tile_h: sheets[0].tile_h,
                duration_ms: durationMs,
                sheets: sheets.map((s) => ({ cols: s.cols, rows: s.rows, tiles: s.tiles })),
            },
            sheets: sheets.map((s) => s.bytes),
        };
        // Bounded: the oldest waiting part makes way (Media makes its own pictures for it).
        while (pending.size > config.maxPending) forget(pending.keys().next().value);
        schedule(id, entry, job, 0, config.delaysMs[0], deps);
    }).catch(() => forget(id));
}

function schedule(id, entry, job, attempt, delayMs, deps) {
    entry.timer = setTimeout(() => send(id, entry, job, attempt, deps), delayMs);
    if (entry.timer.unref) entry.timer.unref();
}

async function send(id, entry, job, attempt, deps) {
    if (pending.get(id) !== entry) return;
    entry.timer = null;
    const media = deps.media || require('../media-client');
    try {
        await media.uploadVodSprite(id, job);
        forget(id);
        console.log(`[Stills] gave Media ${job.sheets.length} sheet(s) for vod ${id}`);
    } catch (err) {
        if (pending.get(id) !== entry) return;
        const status = err && err.name === 'MediaApiError' ? err.status : 0;
        const next = attempt + 1;
        if (!TEMPORARY.has(status) || next >= config.delaysMs.length) {
            forget(id);
            console.warn(`[Stills] Media did not take the sheets for vod ${id} (${status || 'unreachable'}); Media makes its own`);
            return;
        }
        const hinted = Number(err && err.retryAfterS) * 1000;
        const wait = Number.isFinite(hinted) && hinted > 0
            ? Math.min(config.maxRetryAfterMs, Math.max(config.delaysMs[next], hinted)) : config.delaysMs[next];
        schedule(id, entry, job, next, wait, deps);
    }
}

/** Test seam: the parts waiting to be sent, and a clean slate. */
function waiting() { return [...pending.keys()]; }
function reset() { for (const id of [...pending.keys()]) forget(id); }

module.exports = { config, enabled, partEnded, waiting, reset };
