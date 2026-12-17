'use strict';

/**
 * Narrow post-commit ingress for Auto Title V2. Evidence describes a source,
 * never constitutes permission to title a stream. No captures, reads of Chat,
 * prompts, public writes, or timers start here.
 */
const SIGNAL_AGE_MS = 8 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 2000;
// Only exact recognized vision/desk tags, never a selected substring of prose.
const ACTIVITY = new Map([
    ['hiking', ['Outdoors hiking', 'scene']],
    ['camping', ['Camping', 'scene']],
    ['gardening', ['Gardening', 'topic']],
    ['cooking', ['Cooking', 'topic']],
    ['baking', ['Baking', 'topic']],
    ['woodworking', ['Woodworking', 'topic']],
    ['drawing', ['Drawing', 'topic']],
    ['painting', ['Painting', 'topic']],
    ['robotics', ['Robotics', 'topic']],
    ['coding', ['Programming', 'topic']],
    ['programming', ['Programming', 'topic']],
    ['chess', ['Chess', 'game']],
    ['minecraft', ['Minecraft', 'game']],
    ['rocket league', ['Rocket League', 'game']],
    ['league of legends', ['League of Legends', 'game']],
    ['valorant', ['Valorant', 'game']],
    ['counter-strike', ['Counter-Strike', 'game']],
]);
const SAFE_SOUNDS = new Map([
    ['applause', 'Applause'],
    ['laughter', 'Laughter'],
    ['cheering', 'Cheering'],
    ['dog barking', 'Dog barking'],
    ['cat meowing', 'Cat meowing'],
]);

function enabled() {
    return process.env.LIVE_AUTO_TITLE_V2 === '1' && process.env.LIVE_AUTO_TITLE !== 'off';
}
function id(value) {
    if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') return null;
    if (!/^[1-9][0-9]*$/.test(String(value))) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
}
function utc(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) return null;
    const iso = value.replace(' ', 'T');
    const ms = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(iso) ? iso : iso + 'Z');
    return Number.isFinite(ms) ? ms : null;
}
function isSafeObservation(text) {
    return typeof text === 'string' && !!text.trim() && !require('../ai/explicit').isExplicit(text) && !require('../rundown/filters').privateDetail(text);
}
function activity(label) {
    return typeof label === 'string' && label.length <= 48 ? ACTIVITY.get(label.trim().toLowerCase()) : undefined;
}
function canonical(label) { return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

/**
 * Enqueue best-effort work on the SDK's owning transaction, never report an
 * attempted/rolled-back write as a signal. Work runs asynchronously after the
 * outermost commit; thrown/rejected classifiers or sinks don't affect ingest.
 */
function deferAfterCommit(database, work) {
    if (typeof database?.afterCommit !== 'function') return false;
    try {
        database.afterCommit(() => { Promise.resolve().then(work).catch(() => {}); });
        return true;
    } catch { return false; }
}
function defaultSignal(signal) { return require('./auto-title-v2').noteSignal(signal); }

function createSources({ isEnabled = enabled, now = Date.now, noteSignal = defaultSignal } = {}) {
    async function submit(stream, kind, row, observedAtMs, label, category) {
        const streamId = id(stream), rowId = id(row);
        const atMs = observedAtMs, clock = now();
        if (!streamId || !rowId || !Number.isSafeInteger(atMs) || !Number.isFinite(clock) ||
            atMs <= 0 || atMs > clock + MAX_CLOCK_SKEW_MS || atMs < clock - SIGNAL_AGE_MS || !label) return false;
        const source = kind === 'frame' ? 'memory' : kind;
        await noteSignal({ streamId, kind, sourceId: `${source}:${rowId}`, atMs,
            fingerprint: canonical(label), label, category, confidence: 'detected' });
        return true;
    }

    /** Caller captured a fresh live frame, classified it, and committed this memory row. */
    function frame(database, { streamId, rowId, observedAtMs, tags, description } = {}) {
        if (!isEnabled() || !id(streamId) || !id(rowId) || !Number.isSafeInteger(observedAtMs) ||
            !Array.isArray(tags) || !isSafeObservation(description)) return false;
        const selected = tags.slice(0, 10).map(activity).find(Boolean);
        if (!selected) return false;
        return deferAfterCommit(database, () => submit(streamId, 'frame', rowId, observedAtMs, ...selected));
    }

    /** Called only by the live audio writer with already committed row IDs and its observed segment end. */
    async function sounds({ streamId, rows, observedAtMs } = {}) {
        if (!isEnabled() || !id(streamId) || !Array.isArray(rows)) return 0;
        const { tagOf } = require('../ai/sound-captions');
        const labels = new Set();
        let count = 0;
        for (const row of rows) {
            if (row?.kind !== 'sound' || !id(row.id) || !Number.isFinite(row.confidence) || row.confidence > 1) continue;
            const known = tagOf(row.label);
            const label = known && SAFE_SOUNDS.get(known.tag);
            if (!label || row.confidence < Math.max(known.min, 0.8) || labels.has(label)) continue;
            labels.add(label);
            if (await submit(streamId, 'sound', row.id, observedAtMs, label, 'scene')) count++;
        }
        return count;
    }

    /**
     * The desk's committed segment is real, but its episode share and recording
     * decide whether it is safe to use. Do not use Rundown's guest read defaults:
     * missing/errored authority is not public. A linked recording is skipped:
     * a cached audience for a legacy stream is not fresh canonical permission.
     * Quotes, title prose, speakers and private fields never leave.
     */
    function rundown(database, { streamId, rowId } = {}) {
        if (!isEnabled() || !id(streamId) || !id(rowId)) return false;
        return deferAfterCommit(database, async () => {
            const row = await database.prepare(`
                SELECT rt.title AS topic, evidence.observed_sec AS observed_sec, st.started_at AS started_at
                FROM rundown_segments rs
                JOIN streams st ON st.id = rs.stream_id AND st.user_id = rs.user_id AND st.is_live = 1 AND COALESCE(st.is_nsfw, 0) = 0
                JOIN rundown_topics rt ON rt.id = rs.topic_id AND rt.status = 'live'
                JOIN shares sh ON sh.service = 'live' AND sh.kind = 'rundown-episode'
                    AND sh.resource_id = CAST(rs.stream_id AS text) AND sh.audience = 'public'
                JOIN linked_accounts la ON la.user_id = st.user_id AND la.service = 'network'
                    AND la.subject_id = sh.owner_subject->>'id'
                JOIN LATERAL (
                    SELECT max(tl.start_sec) AS observed_sec FROM stream_timeline_events tl
                    WHERE tl.stream_id = rs.stream_id AND tl.user_id = rs.user_id AND tl.kind = 'speech'
                      AND tl.start_sec BETWEEN GREATEST(0, rs.start_sec - 1) AND LEAST(rs.end_sec + 1, rs.start_sec + 480)
                ) evidence ON evidence.observed_sec IS NOT NULL
                LEFT JOIN rundown_visibility rv ON rv.stream_id = st.id
                WHERE rs.id = ? AND rs.stream_id = ? AND rs.status = 'live' AND rs.score >= 3
                  AND NOT EXISTS (SELECT 1 FROM arena_opt_outs ao WHERE ao.user_id = rs.user_id)
                  AND rs.vod_id IS NULL AND (rv.stream_id IS NULL OR rv.vod_audience = 'public')
            `).get(id(rowId), id(streamId));
            // Only one committed known topic, with its underlying Live observation offset.
            const selected = activity(row?.topic);
            const start = utc(row?.started_at), seconds = Number(row?.observed_sec);
            if (!selected || start == null || row?.observed_sec == null || !Number.isFinite(seconds) || seconds < 0) return;
            await submit(streamId, 'rundown', rowId, Math.round(start + seconds * 1000), ...selected);
        });
    }

    return { frame, sounds, rundown };
}

module.exports = { enabled, createSources, deferAfterCommit, ...createSources() };
