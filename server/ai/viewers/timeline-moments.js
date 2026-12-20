/**
 * AI viewers — timeline moment source (plan-ai-viewers-1219 §1: the transcript's speech lines and audio events).
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." Live's timeline job already writes speech and sound rows into stream_timeline_events;
 * this source reads the new rows in a bounded window and turns each into the event shape moments.js classifies:
 *   speech → { source: 'speech', text, at, streamId }
 *   sound  → { source: 'audio', kind: 'sound', label, confidence?, at, streamId }
 * The first poll for a stream only records the rows already in the window (a late worker never replays old speech);
 * subsequent polls return only unseen rows. Read failures, offline streams, malformed rows and empty rows emit
 * nothing and never throw. State is bounded per stream and by streams; wiring into the engine's moments loop waits
 * on the open engine/moments changes.
 */
'use strict';

const TIMELINE_WINDOW_SEC = 120;
const TIMELINE_MAX_ROWS = 80;
const TIMELINE_MAX_STREAMS = 200;
const TIMELINE_MAX_KEYS = 500;

const clip = (value, n) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const parseTs = (v) => {
    if (!v) return null;
    const t = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} /.test(t) ? `${t.replace(' ', 'T')}Z` : t);
    const ms = d.getTime();
    return Number.isFinite(ms) ? ms : null;
};

function createTimelineMomentSource({ readTimeline = null, now = () => Date.now(), windowSec = TIMELINE_WINDOW_SEC, maxRows = TIMELINE_MAX_ROWS, maxStreams = TIMELINE_MAX_STREAMS } = {}) {
    const streams = new Map();   // String(stream.id) → { keys: Map(sig → startSec), offset }
    const win = Math.max(5, Math.min(300, Number(windowSec) || TIMELINE_WINDOW_SEC));
    const rowsCap = Math.max(1, Math.min(200, Number(maxRows) || TIMELINE_MAX_ROWS));
    const streamCap = Math.max(1, Math.min(2000, Number(maxStreams) || TIMELINE_MAX_STREAMS));
    const read = readTimeline || (async (streamId, opts) => {
        const db = require('../../db/database');
        return db.getTimeline(streamId, opts);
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
            const text = clip(row.text, 500);
            if (!text) return null;
            return { source: 'speech', text, at, streamId: stream.id };
        }
        const label = clip(row.label, 80);
        if (!label) return null;
        const conf = Number(row.confidence);
        const ev = { source: 'audio', kind: 'sound', label, at, streamId: stream.id };
        if (Number.isFinite(conf)) ev.confidence = Math.max(0, Math.min(1, conf));
        return ev;
    }

    /**
     * Poll one live stream's timeline window. → array of new speech/audio events (empty on first baseline poll,
     * offline stream, read failure or no new rows). Never throws.
     */
    async function poll(stream, { offsetSec = null, nowMs = now() } = {}) {
        try {
            if (!stream || stream.id == null) return [];
            if (stream.is_live != null && !(stream.is_live === true || Number(stream.is_live) === 1)) return [];
            const atMs = nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
            const off = offsetOf(stream, atMs, offsetSec);
            const key = String(stream.id);
            const from = Math.max(0, off - win);
            const to = off;
            let rows;
            try { rows = await read(stream.id, { from, to, limit: rowsCap }); }
            catch { return []; }
            rows = Array.isArray(rows) ? rows.slice(0, rowsCap) : [];
            let state = streams.get(key);
            const baseline = !state;
            if (!state) state = { keys: new Map(), offset: off };
            const pruneBefore = from - 60;
            for (const [k, startSec] of state.keys) {
                if (!Number.isFinite(startSec) || startSec < pruneBefore) state.keys.delete(k);
            }
            const events = [];
            for (const row of rows) {
                const startSec = Number(row && row.start_sec);
                if (!Number.isFinite(startSec) || startSec < from - 0.001 || startSec > to + 0.001) continue;
                const kind = String((row && row.kind) || '');
                const content = kind === 'speech' ? clip(row.text, 500) : kind === 'sound' ? clip(row.label, 80) : '';
                if (!content) continue;
                const sig = kind === 'speech' ? `speech|${startSec}|${content.toLowerCase()}` : `sound|${startSec}|${content}`;
                if (state.keys.has(sig)) continue;
                state.keys.set(sig, startSec);
                if (state.keys.size > TIMELINE_MAX_KEYS) state.keys.delete(state.keys.keys().next().value);
                if (!baseline) {
                    const ev = toEvent(row, stream, { atMs, off });
                    if (ev) events.push(ev);
                }
            }
            state.offset = off;
            streams.delete(key);
            streams.set(key, state);
            while (streams.size > streamCap) streams.delete(streams.keys().next().value);
            return baseline ? [] : events;
        } catch { return []; }
    }

    return {
        poll,
        forget(streamId) { streams.delete(String(streamId)); },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) {
            const s = streams.get(String(streamId));
            return s ? { offset: s.offset, keys: s.keys.size } : null;
        },
    };
}

module.exports = {
    createTimelineMomentSource, parseTs,
    TIMELINE_WINDOW_SEC, TIMELINE_MAX_ROWS, TIMELINE_MAX_STREAMS, TIMELINE_MAX_KEYS,
};
