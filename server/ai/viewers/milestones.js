/**
 * AI viewers — stream milestone moments (plan-ai-viewers-1219 §1: "stream milestones (going live, a new title, a
 * long silence ending)").
 *
 * The owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic and not
 * less spammy and more reactiony, and also like use all the AI features and analysis and transcriptions and all
 * the other data together." A stream milestone is one of the sources moments.js accepts: this tracker watches a
 * stream's `is_live` / `title` snapshots and its speech timestamps, and emits one
 * `{ source: 'milestone', kind: 'milestone', streamId, at, text }` event only on a real change:
 *   - going live (first live snapshot, or live after offline);
 *   - a new non-empty title while already live (case/whitespace-only edits are ignored);
 *   - speech resuming after at least `silenceMs` (default 90 s) of quiet.
 * Quiet streams and ordinary speech stay quiet; malformed input never throws; per-stream state is bounded and
 * resets its speech clock when the stream ends or goes live again. Wiring into the engine's moments loop waits on
 * the open engine/moments changes.
 */
'use strict';

const MILESTONE_MAX_STREAMS = 200;
const MILESTONE_SILENCE_MS = 90_000;

const clip = (value, n) => String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const titleKey = (value) => String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim();
const isLive = (stream) => !!stream && (stream.is_live === true || Number(stream.is_live) === 1);

function formatGap(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
}

function eventFor(streamId, at, text) {
    const t = clip(text, 240);
    return t ? { source: 'milestone', kind: 'milestone', streamId, at, text: t } : null;
}

function createMilestoneTracker({ now = () => Date.now(), maxStreams = MILESTONE_MAX_STREAMS, silenceMs = MILESTONE_SILENCE_MS } = {}) {
    const streams = new Map();   // String(id) → { id, live, title, lastSpeechAt, at }
    const limit = Math.max(1, Math.min(2000, Number(maxStreams) || MILESTONE_MAX_STREAMS));
    const quietGap = Math.max(1, Number(silenceMs) || MILESTONE_SILENCE_MS);

    function touch(key, state) {
        streams.delete(key);
        streams.set(key, state);
        while (streams.size > limit) streams.delete(streams.keys().next().value);
    }

    /**
     * Observe a stream snapshot ({ id, is_live, title }). → one milestone event or null.
     * First live observation (or live again after offline) is "going live"; a title change only counts while
     * already live, and an empty title never invents a change or erases the last known non-empty title.
     */
    function observe(stream, { at = now() } = {}) {
        if (!stream || stream.id == null) return null;
        const key = String(stream.id);
        const ts = Number.isFinite(Number(at)) ? Number(at) : now();
        const live = isLive(stream);
        const title = clip(stream.title, 140);
        const prev = streams.get(key) || null;
        const wasLive = !!(prev && prev.live);
        const sameTitle = !!(prev && prev.title && title && titleKey(prev.title) === titleKey(title));
        const knownTitle = sameTitle ? prev.title : (title || (prev && prev.title) || '');
        const keptSpeech = prev && prev.live && live ? prev.lastSpeechAt : null;
        let event = null;
        if (live && !wasLive) {
            event = eventFor(stream.id, ts, 'stream went live');
        } else if (live && wasLive && prev && prev.title && title && !sameTitle) {
            event = eventFor(stream.id, ts, `new title: "${title}"`);
        }
        touch(key, { id: stream.id, live, title: knownTitle, lastSpeechAt: keptSpeech, at: ts });
        return event;
    }

    /**
     * Note speech at `at` (ms) for a stream (object or id). → a "speaking again after …" milestone when the gap
     * since the previous speech is at least `silenceMs`, else null. Out-of-order/duplicate times and offline
     * streams do not move the clock or emit.
     */
    function speech(streamOrId, at = now()) {
        const rawId = streamOrId && typeof streamOrId === 'object' ? streamOrId.id : streamOrId;
        if (rawId == null) return null;
        const key = String(rawId);
        const state = streams.get(key);
        if (!state || !state.live) return null;
        const t = Number(at);
        if (!Number.isFinite(t)) return null;
        if (state.lastSpeechAt != null) {
            if (t <= state.lastSpeechAt) return null;
            const gap = t - state.lastSpeechAt;
            state.lastSpeechAt = t;
            state.at = t;
            touch(key, state);
            if (gap >= quietGap) return eventFor(state.id, t, `speaking again after ${formatGap(gap)} of silence`);
            return null;
        }
        state.lastSpeechAt = t;
        state.at = t;
        touch(key, state);
        return null;
    }

    return {
        observe,
        speech,
        forget(streamId) { streams.delete(String(streamId)); },
        clear() { streams.clear(); },
        size: () => streams.size,
        snapshot(streamId) {
            const s = streams.get(String(streamId));
            return s ? { live: s.live, title: s.title, lastSpeechAt: s.lastSpeechAt, at: s.at } : null;
        },
    };
}

module.exports = { createMilestoneTracker, formatGap, MILESTONE_MAX_STREAMS, MILESTONE_SILENCE_MS };
