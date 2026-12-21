/**
 * AI viewers — timeline moment source (plan-ai-viewers-1219 §1: the transcript's speech lines and audio events).
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." Live's timeline job already writes speech and sound rows into stream_timeline_events;
 * this source reads new rows through a stable per-stream row-id cursor and turns each into the event shape
 * moments.js classifies:
 *   speech → { source: 'speech', text, at, streamId }   (prefers the stored English text_en, else raw text)
 *   sound  → { source: 'audio', kind: 'sound', label, confidence?, at, streamId }
 * The first successful poll records the current highest eligible row id as its baseline (a late worker never
 * replays old speech); later polls read only rows with id > cursor in ascending id order. Because the cursor is a
 * row id, dense timelines drain across polls, equal start times stay distinct, and late rows with older start times
 * are delivered once. Polls for one stream are serialized in call order, and forget()/clear() fence off any
 * in-flight poll so a late read cannot emit rows or overwrite newer state. Read failures preserve state: a cold
 * failure stays unprimed so recovery baselines at the current max, and a warm failure keeps the cursor so recovery
 * resumes after the last delivered id. Offline streams, malformed rows, malformed reads and empty reads emit nothing
 * and never throw. State is bounded per stream and by streams; wiring into the engine's moments loop waits on the
 * open engine/moments changes.
 */
'use strict';

const TIMELINE_MAX_ROWS = 80;
const TIMELINE_MAX_STREAMS = 200;

const clip = (value, n) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const parseTs = (v) => {
    if (!v) return null;
    const t = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} /.test(t) ? `${t.replace(' ', 'T')}Z` : t);
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
};

/** A timeline row id is a non-negative safe integer (number, bigint or all-digit string); anything else is invalid. */
function parseId(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
    if (typeof value === 'bigint') return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
    if (typeof value === 'string') {
        const s = value.trim();
        if (!/^\d+$/.test(s)) return null;
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : null;
    }
    return null;
}

/** Explicit numeric confidence clamped 0..1; null means unknown (omit it) while explicit 0 is preserved. */
function parseConfidence(value) {
    if (value == null) return null;
    let n;
    if (typeof value === 'number') n = value;
    else if (typeof value === 'string') {
        const s = value.trim();
        if (!s) return null;
        n = Number(s);
    } else return null;
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

function createTimelineMomentSource({ readSince = null, readMaxId = null, now = () => Date.now(), maxRows = TIMELINE_MAX_ROWS, maxStreams = TIMELINE_MAX_STREAMS } = {}) {
    const streams = new Map();   // String(stream.id) → { cursor: last seen row id, primed: baseline taken }
    const controls = new Map();  // String(stream.id) → { epoch, tail, active } serialized poll chain
    let generation = 0;          // bumped by clear(); forget() bumps the stream control's epoch
    const rowsCap = Math.max(1, Math.min(200, Number(maxRows) || TIMELINE_MAX_ROWS));
    const streamCap = Math.max(1, Math.min(2000, Number(maxStreams) || TIMELINE_MAX_STREAMS));
    const readRowsSince = readSince || (async (streamId, afterId, limit) => {
        const db = require('../../db/database');
        return db.getTimelineSince(streamId, afterId, limit);
    });
    const readMax = readMaxId || (async (streamId) => {
        const db = require('../../db/database');
        return db.getTimelineMaxId(streamId);
    });

    function offsetOf(stream, atMs, explicit) {
        if (explicit != null && Number.isFinite(Number(explicit))) return Math.max(0, Number(explicit));
        const started = parseTs(stream.started_at);
        return started != null ? Math.max(0, Math.round((atMs - started) / 1000)) : 0;
    }

    function eventAt(stream, startSec, atMs, off) {
        const started = parseTs(stream.started_at);
        return started != null ? Math.round(started + startSec * 1000) : Math.round(atMs - Math.max(0, off - startSec) * 1000);
    }

    function toEvent(row, stream, { atMs, off }) {
        if (!row || typeof row !== 'object') return null;
        const kind = String(row.kind || '');
        if (kind !== 'speech' && kind !== 'sound') return null;
        const startSec = Number(row.start_sec);
        if (!Number.isFinite(startSec) || startSec < 0) return null;
        const at = eventAt(stream, startSec, atMs, off);
        if (!Number.isFinite(at)) return null;
        if (kind === 'speech') {
            const translated = typeof row.text_en === 'string' ? clip(row.text_en, 500) : '';
            const text = translated || clip(row.text, 500);
            if (!text) return null;
            return { source: 'speech', text, at, streamId: stream.id };
        }
        const label = clip(row.label, 80);
        if (!label) return null;
        const ev = { source: 'audio', kind: 'sound', label, at, streamId: stream.id };
        const confidence = parseConfidence(row.confidence);
        if (confidence != null) ev.confidence = confidence;
        return ev;
    }

    function touch(key, state) {
        streams.delete(key);
        streams.set(key, state);
        while (streams.size > streamCap) streams.delete(streams.keys().next().value);
    }

    function tokenValid(token) {
        return token.control.epoch === token.epoch && token.global === generation;
    }

    async function runPoll(stream, key, token, atMs, off) {
        if (!tokenValid(token)) return [];
        try {
            let state = streams.get(key);
            if (!state) {
                state = { cursor: 0, primed: false };
                touch(key, state);
            }
            if (!state.primed) {
                let maxId;
                try { maxId = await readMax(stream.id); }
                catch { return []; }
                if (!tokenValid(token)) return [];
                const baseline = parseId(maxId);
                if (baseline == null) return [];
                state.cursor = baseline;
                state.primed = true;
                touch(key, state);
                return [];
            }
            const fromCursor = state.cursor;
            let rows;
            try { rows = await readRowsSince(stream.id, fromCursor, rowsCap); }
            catch { return []; }
            if (!tokenValid(token)) return [];
            if (!Array.isArray(rows)) rows = [];
            const byId = new Map();
            for (const row of rows) {
                const id = parseId(row && row.id);
                if (id == null || id <= fromCursor || byId.has(id)) continue;
                byId.set(id, row);
            }
            const items = [...byId.entries()].sort((a, b) => a[0] - b[0]).slice(0, rowsCap);
            const events = [];
            let cursor = fromCursor;
            for (const [id, row] of items) {
                cursor = id;
                const kind = String(row.kind || '');
                if (kind !== 'speech' && kind !== 'sound') continue;
                const ev = toEvent(row, stream, { atMs, off });
                if (ev) events.push(ev);
            }
            state.cursor = cursor;
            touch(key, state);
            return events;
        } catch { return []; }
    }

    /**
     * Poll one live stream's timeline cursor. → array of new speech/audio events (empty on the first baseline poll,
     * offline stream, read failure, malformed read or no new rows). Polls for one stream are serialized in call
     * order; forget()/clear() invalidate pending polls so a late read cannot emit or overwrite newer state.
     * Never throws.
     */
    async function poll(stream, { offsetSec = null, nowMs = now() } = {}) {
        try {
            if (!stream || stream.id == null) return [];
            if (stream.is_live != null && !(stream.is_live === true || Number(stream.is_live) === 1)) return [];
            const atMs = nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
            const off = offsetOf(stream, atMs, offsetSec);
            const key = String(stream.id);
            let control = controls.get(key);
            if (!control) {
                control = { epoch: 0, tail: Promise.resolve(), active: 0 };
                controls.set(key, control);
            }
            const token = { control, epoch: control.epoch, global: generation };
            control.active += 1;
            const run = control.tail.then(() => runPoll(stream, key, token, atMs, off));
            control.tail = run.then(() => {}, () => {});
            try {
                return await run;
            } finally {
                control.active -= 1;
                if (control.active === 0 && controls.get(key) === control) controls.delete(key);
            }
        } catch { return []; }
    }

    return {
        poll,
        forget(streamId) {
            const key = String(streamId);
            streams.delete(key);
            const control = controls.get(key);
            if (control) {
                control.epoch += 1;
                controls.delete(key);
            }
        },
        clear() {
            generation += 1;
            streams.clear();
            controls.clear();
        },
        size: () => streams.size,
        snapshot(streamId) {
            const s = streams.get(String(streamId));
            return s ? { cursor: s.cursor, primed: s.primed } : null;
        },
    };
}

module.exports = {
    createTimelineMomentSource, parseTs,
    TIMELINE_MAX_ROWS, TIMELINE_MAX_STREAMS,
};
