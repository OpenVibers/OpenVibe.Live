'use strict';
/**
 * Live → OpenVibe.Events: stream lifecycle as durable events (roadmap Wave 3, ADR-004, ADR-020).
 *
 *   live.stream.started   a stream row went live       (subject: stream <id>, revision 1)
 *   live.stream.ended     a live stream row ended       (subject: stream <id>, revision 2)
 *
 * Events are written to Live's own `event_outbox` table inside the same database transaction as the
 * streams row (database.js onStreamLifecycle), and a relay publishes them with Live's service
 * token (audience openvibe.events, capability events.event.publish). If Events or Network is down
 * the rows wait and are retried with backoff; going live never waits on either.
 *
 * The same outbox carries Live's other events (enqueue()): live.release.deployed from the deploy
 * notice (server/events/release-events.js).
 *
 * Off unless EVENTS_URL and OV_OAUTH_CLIENT_SECRET are set (EVENTS_PUBLISH=off disables it).
 * Payloads carry public channel facts only (the stream is already listed publicly); consumers such
 * as Network's go-live notifications decide who hears about it.
 */
const { createClient } = require('openvibe-sdk/core');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createEventsClient, createPgOutbox } = require('openvibe-sdk/events');
const db = require('../db/database');
const identity = require('../auth/identity-sync');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENTS_URL = (process.env.EVENTS_URL || '').replace(/\/+$/, '');
const NETWORK_INTERNAL_URL = (process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const CLIENT_ID = process.env.OV_OAUTH_CLIENT_ID || 'live';
const CLIENT_SECRET = process.env.OV_OAUTH_CLIENT_SECRET || '';
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;

let outbox = null;
const stats = { queued: 0, lastError: null };

const DATASET_LABELS = new Set(['nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers']);
const zeroFlag = (v) => v != null && (v === false || Number(v) === 0);
const validLabelList = (v) => Array.isArray(v) && v.every((l) => typeof l === 'string' && DATASET_LABELS.has(l));

/** Whether Live's own authoritative facts allow this ended stream into public open datasets. Unknown is never affirmative. */
function datasetEligible(s, subjectId) {
    if (!subjectId || !SUBJECT_RE.test(String(subjectId))) return false;
    if (s.unlisted) return false;   // hidden on air too: what it was before is not worth a public dataset (migration 0078)
    if (s.managed_kind !== 'normal' && s.managed_kind !== 'agent') return false;
    if (s.managed_kind === 'agent' && s.agent_visibility !== 'public') return false;
    if (!zeroFlag(s.is_nsfw) || !zeroFlag(s.channel_force_nsfw) || !zeroFlag(s.channel_nsfw)) return false;
    if (!zeroFlag(s.is_banned) || !zeroFlag(s.is_test) || s.deleted_at != null) return false;
    const raw = s.content_labels;
    let labels = raw;
    if (typeof labels === 'string') { try { labels = JSON.parse(labels); } catch { return false; } }
    if (!labels || typeof labels !== 'object' || Array.isArray(labels) || !validLabelList(labels.labels)) return false;
    if (labels.suggested !== undefined && !validLabelList(labels.suggested)) return false;
    if (labels.labels.includes('18+')) return false;
    return true;
}

/** The envelope for one lifecycle change, read inside the caller's transaction. */
async function envelopeFor(kind, streamId, { leaving = false } = {}) {
    const s = await db.getDb().prepare(`SELECT s.id, s.user_id, s.title, s.category, s.protocol, s.is_nsfw, s.started_at, s.ended_at,
            s.duration_seconds, s.managed_stream_id, s.content_labels, u.username, u.display_name, u.is_banned, u.is_test, u.deleted_at,
            ms.kind AS managed_kind, (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted, a.visibility AS agent_visibility, ch.force_nsfw AS channel_force_nsfw, ch.is_nsfw AS channel_nsfw
        FROM streams s JOIN users u ON u.id = s.user_id
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        LEFT JOIN agent_streams a ON a.managed_stream_id = s.managed_stream_id
        LEFT JOIN channels ch ON ch.user_id = s.user_id
        WHERE s.id = ?`).get(streamId);
    if (!s) return null;
    // An unlisted stream (migration 0078) is no public fact: neither its start nor its end is told. `leaving` is the
    // switch pressed on air: the sites that heard "started" hear "ended" now, though the stream goes on.
    if (s.unlisted && !leaving) return null;
    // A private or unlisted agent stream (migration 0027) is no public fact either. Its end is told only to close a
    // start that was told while it was public. So is the end `leaving` tells: a start never told (an unlisted or a
    // private agent stream's, whose slot is then made unlisted) gets no "ended" either. The row is written with every
    // start told (below), so its absence is "never told".
    const hiddenAgent = s.managed_kind === 'agent' && s.agent_visibility !== 'public';
    if (hiddenAgent && kind !== 'ended') return null;
    if (hiddenAgent || leaving) {
        const told = await db.getDb().prepare('SELECT 1 FROM stream_dataset_eligibility WHERE stream_id = ?').get(s.id);
        if (!told) return null;
    }
    if (leaving && !s.ended_at) s.ended_at = new Date().toISOString();
    const subjectId = await identity.subjectOf(s.user_id);
    const eligibleNow = datasetEligible(s, subjectId);
    if (kind === 'started') {
        // Snapshot the producer-verified public facts at the start: an absent row later is unknown and not eligible.
        await db.getDb().prepare(`INSERT INTO stream_dataset_eligibility (stream_id, eligible_at_start, public_whole_session)
            VALUES (?, ?, ?) ON CONFLICT(stream_id) DO NOTHING`).run(s.id, eligibleNow, eligibleNow);
    }
    const channel = { username: s.username, display_name: s.display_name || s.username, url: `https://openvibe.live/@${encodeURIComponent(s.username)}` };
    if (subjectId) channel.subject = { type: 'user', id: subjectId };
    const payload = {
        stream_id: s.id,
        channel,
        title: s.title,
        category: s.category || null,
        protocol: s.protocol,
        is_nsfw: !!s.is_nsfw,
        started_at: toIso(s.started_at),
    };
    if (kind === 'ended') {
        payload.ended_at = toIso(s.ended_at);
        payload.duration_seconds = s.duration_seconds == null ? null : Number(s.duration_seconds);
        // Producer-verified public-dataset eligibility: Live's own facts for the WHOLE session, never inferred by a consumer.
        const session = await db.getDb().prepare('SELECT public_whole_session FROM stream_dataset_eligibility WHERE stream_id = ?').get(s.id);
        payload.dataset_eligible = Boolean(session && session.public_whole_session === true && eligibleNow);
        // Contracts 0.68.0 (WS-E task 6): the stream's totals for creator analytics on Network. Counts only,
        // computed here in the transaction that ends the row (stream_analytics is refreshed as a side effect).
        try {
            const a = await db.computeAndCacheStreamAnalytics(s.id);
            if (a) {
                const n = (v) => Math.max(0, Math.round(Number(v) || 0));
                payload.stats = { peak_viewers: n(a.peak_viewers), avg_viewers: Math.max(0, Math.round((Number(a.avg_viewers) || 0) * 10) / 10), unique_chatters: n(a.unique_chatters), messages: n(a.total_messages), watch_minutes: n(a.total_watch_minutes) };
            }
        } catch { /* the event goes without stats rather than not at all */ }
    }
    return {
        event_type: `live.stream.${kind}`,
        actor: subjectId ? { type: 'user', id: subjectId } : { type: 'service', id: 'live' },
        subject: { type: 'stream', id: String(s.id), revision: kind === 'started' ? 1 : 2 },
        visibility: 'public',
        priority: 'important',
        payload,
    };
}

// SQLite ov_now() is UTC without a zone ('2026-09-23 01:30:00').
function toIso(v) {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A live stream leaves the public lists (it became unlisted on air). */
async function leave(streamId) {
    if (!outbox) return false;
    await db.getDb().tx(async () => {
        const env = await envelopeFor('ended', streamId, { leaving: true });
        if (env) await outbox.enqueue(db.getDb(), env);
    });
    stats.queued++;
    Promise.resolve(outbox.kick()).catch((err) => { stats.lastError = err.message; });
    return true;
}

let pruneTimer = null;

function init({ eventsUrl = EVENTS_URL, clientSecret = CLIENT_SECRET, fetchImpl, intervalMs } = {}) {
    if (outbox) return outbox;
    if (process.env.EVENTS_PUBLISH === 'off' || !eventsUrl || !clientSecret) {
        return null;
    }
    const tokens = createServiceTokenClient({ tokenUrl: `${NETWORK_INTERNAL_URL}/oauth/token`, clientId: CLIENT_ID, clientSecret, fetch: fetchImpl });
    const client = createClient({ baseUrls: { events: eventsUrl }, tokenProvider: tokens, fetch: fetchImpl, retries: 0 });
    const events = createEventsClient(client, { source: 'live' });
    // The PostgreSQL outbox (migrations/0002_live.sql event_outbox): rows are claimed with a lease, so a second
    // process never double-sends.
    outbox = createPgOutbox(db.getDb(), {
        events,
        intervalMs: intervalMs || 2000,
        onError: (err) => {
            const msg = err && err.message;
            if (msg !== stats.lastError) console.warn('[Events] publish failed (will retry):', msg);
            stats.lastError = msg;
        },
    });
    db.onStreamLifecycle(async (kind, streamId) => {
        const env = await envelopeFor(kind, streamId);
        if (!env) return;
        await outbox.enqueue(db.getDb(), env);
        stats.queued++;
        db.getDb().afterCommit(() => { if (outbox) Promise.resolve(outbox.kick()).catch((err) => { stats.lastError = err.message; }); });
    });
    outbox.start();
    pruneTimer = setInterval(() => { if (outbox) outbox.prune().catch(() => { /* next time */ }); }, PRUNE_EVERY_MS);
    if (pruneTimer.unref) pruneTimer.unref();
    outbox.pending().then((n) => console.log(`[Events] stream lifecycle to ${eventsUrl} (${n} pending)`), () => {});
    return outbox;
}

/**
 * Queue another Live event in the outbox. MUST run inside the transaction that makes the change it
 * describes (the SDK outbox refuses otherwise); throws when the insert fails so the change rolls
 * back with it. Returns the envelope, or null while publishing is off. Call init() before the
 * transaction (it is idempotent), and kick() after the commit.
 */
async function enqueue(envelope) {
    if (!outbox) return null;
    // The process-wide handle joins the caller's ambient db.tx(), so the event commits or rolls back with the change.
    const env = await outbox.enqueue(db.getDb(), envelope);
    stats.queued++;
    return env;
}

/** Wake the relay once the transaction that queued an event has committed. */
function kick() { if (outbox) db.getDb().afterCommit(() => { if (outbox) Promise.resolve(outbox.kick()).catch((err) => { stats.lastError = err.message; }); }); }

/** Whether publishing is on, and this process's counters (synchronous: callers branch on `enabled`). */
function status() {
    if (!outbox) return { enabled: false };
    return { enabled: true, queued_since_boot: stats.queued, last_error: stats.lastError };
}

/** status() plus the outbox's pending and rejected counts (queries). */
async function counts() {
    if (!outbox) return { enabled: false };
    return { ...status(), pending: Number(await outbox.pending()), rejected: Number(await outbox.rejected()) };
}

/**
 * Shutdown: the relay sends nothing more (it ran on past the pool's end, "Cannot use a pool after calling end on the
 * pool", 2026-10-23) and a send in flight finishes first. Events queued while the process drains stay in the outbox
 * for the next boot: enqueue() still writes, kick() no longer wakes the relay.
 */
function stop() {
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
    return outbox ? outbox.stop() : Promise.resolve();
}

function _reset() { stop(); outbox = null; db.onStreamLifecycle(null); stats.queued = 0; stats.lastError = null; }

module.exports = { init, enqueue, kick, stop, status, counts, envelopeFor, leave, datasetEligible, _reset };
