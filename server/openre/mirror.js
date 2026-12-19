'use strict';
/**
 * OpenRestream sessions → Live's `streams` table (roadmap Wave 7, ADR-009: Live observes sessions through
 * OpenRestream events and APIs). Watch pages, discovery, go-live notifications and analytics keep working
 * because an OpenRestream-ingested session becomes an ordinary live `streams` row.
 *
 *   POST /internal/openre-events   the endpoint of Live's OpenVibe.Events subscription (topic
 *                                  openre.session.*), signed with OPENRE_EVENTS_SECRET. Each event
 *                                  is applied exactly once (openvibe-sdk inbox, consumer
 *                                  'live-openre-mirror'), in revision order per session.
 *   reconcile (every 30 s)         for mirrored live sessions only: asks OpenRestream for the session,
 *                                  keeps the row's heartbeat fresh, ends it if OpenRestream says it ended
 *                                  (covers a missed event). Does nothing when no row is mirrored.
 *
 * Consent: a session is mirrored only when its slot is switched to OpenRestream on Live AND the OpenRestream
 * definition says mirror_to_live (plan §15.10 "explicit visibility and consent").
 */
const db = require('../db/database');
const client = require('./openre-client');
const { authorityOf } = require('./authority');

const CONSUMER = 'live-openre-mirror';
const RECONCILE_MS = 30000;
// A mirrored session OpenRestream has not confirmed for this long is left to Live's stale cleanup.
const CONFIRM_WINDOW_MIN = 30;
let inbox = null;
let timer = null;
let backfillTimer = null;

function ensureInbox() {
    if (inbox) return inbox;
    // The PostgreSQL inbox: the receipt and the apply commit together (its table, idempotency_receipts, is migrated).
    const { createPgInbox } = require('openvibe-sdk/events');
    inbox = createPgInbox(db.getDb());
    return inbox;
}

function slotRef(payload) {
    const refs = Array.isArray(payload && payload.external_refs) ? payload.external_refs : [];
    const r = refs.find(x => x && x.service === 'live' && x.type === 'managed_stream');
    const id = r ? parseInt(r.id, 10) : NaN;
    return Number.isInteger(id) && id > 0 ? id : null;
}

const toSqlTime = (iso) => { const d = iso ? new Date(iso) : new Date(); return Number.isNaN(d.getTime()) ? null : d.toISOString().replace('T', ' ').slice(0, 19); };

/**
 * Apply one event (inside the inbox transaction). Returns { outcome, after? } where after() runs
 * once the transaction committed (go-live notifications must not fire for a rolled-back row).
 */
async function apply(event) {
    const type = String(event && event.event_type || '');
    const p = event.payload || {};
    const sessionId = String(p.session_id || (event.subject && event.subject.id) || '');
    const revision = Number(event.subject && event.subject.revision) || 0;
    if (event.source !== 'openre') return { outcome: 'ignored' };
    if (!/^openre\.session\.(started|ended|failed)$/.test(type) || !/^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(sessionId)) return { outcome: 'ignored' };
    const known = await db.get('SELECT * FROM openre_sessions WHERE session_id = ?', [sessionId]);
    if (known && known.revision >= revision) return { outcome: 'stale' };

    if (type === 'openre.session.started') {
        const slotId = slotRef(p);
        const slot = slotId ? await db.getManagedStreamById(slotId) : null;
        if (!slot || authorityOf(slot) !== 'openre' || !p.mirror_to_live) return { outcome: 'not_mirrored' };
        const user = await db.getUserById(slot.user_id);
        if (!user || user.is_banned) return { outcome: 'not_mirrored' };
        // Take the lifecycle lock before selecting/writing a waiting row. The outer inbox
        // transaction retains its row locks through dedup; reversing this order can deadlock.
        return db.withBroadcastLifecycle(user.id, async () => {
            const latest = await db.get('SELECT revision FROM openre_sessions WHERE session_id = ?', [sessionId]);
            if (latest && latest.revision >= revision) return { outcome: 'stale' };
            // A WebRTC session (a robot's camera, a WHIP encoder) is a 'webrtc' row: the watch page joins OpenRestream's own
            // viewer signaling for it (signalingFor below). Everything else plays as HTTP-FLV through the RTMP proxy.
            const rowProtocol = p.protocol === 'webrtc' ? 'webrtc' : 'rtmp';
            // A row made by the Go Live page waiting for RTMP is used, like Live's own RTMP ingest does.
            const waiting = rowProtocol !== 'rtmp' ? null : await db.get(`SELECT s.id FROM streams s LEFT JOIN openre_sessions o ON o.stream_id = s.id
                WHERE s.managed_stream_id = ? AND s.is_live = 1 AND s.ended_at IS NULL AND s.protocol = 'rtmp' AND o.session_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM streams newer WHERE newer.user_id = s.user_id
                      AND newer.managed_stream_id = s.managed_stream_id AND newer.id > s.id)
                ORDER BY s.id DESC LIMIT 1`, [slot.id]);
            let streamId;
            let created = false;
            if (waiting) {
                const attached = await db.run(`UPDATE streams SET started_at = ov_now(), last_heartbeat = ov_now()
                    WHERE id = ? AND user_id = ? AND managed_stream_id = ? AND is_live = 1 AND ended_at IS NULL`, [waiting.id, user.id, slot.id]);
                if (attached.changes === 1) streamId = waiting.id;
            }
            if (!streamId) {
                const channel = await db.ensureChannel(user.id);
                streamId = Number((await db.createStream({
                    user_id: user.id,
                    channel_id: channel && channel.id,
                    managed_stream_id: slot.id,
                    title: slot.title || `${user.display_name || user.username}'s Stream`,
                    description: slot.description || '',
                    category: slot.category || null,
                    protocol: rowProtocol,
                    is_nsfw: slot.is_nsfw ? 1 : 0,
                })).lastInsertRowid);
                await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
                created = true;
            }
            await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, confirmed_at, updated_at)
                VALUES (?, ?, ?, 'live', ?, ?, ov_now(), ov_now())
                ON CONFLICT(session_id) DO UPDATE SET stream_id = excluded.stream_id, state = 'live', revision = excluded.revision, confirmed_at = ov_now(), updated_at = ov_now()`,
            [sessionId, slot.id, streamId, revision, toSqlTime(p.started_at)]);
            const ended = await db.endOtherLiveStreamsForSlot(slot.id, streamId);
            return {
                outcome: created ? 'created' : 'attached',
                after: async () => {
                    // Only remember committed rows, and retry independently of the inbox transaction.
                    void require('../streaming/first-media').note(streamId);
                    for (const sid of ended) { try { require('../streaming/broadcast-server').endStream(sid); } catch { /* */ } }
                    const stream = await db.getStreamById(streamId) || { id: streamId };
                    try { require('../streaming/live-events').announceGoLive(stream, user); } catch { /* */ }
                    console.log(`[OpenRestream] session ${sessionId} mirrored into stream ${streamId} (${user.username}, slot ${slot.id})`);
                },
            };
        });
    }

    // ended / failed: enter the same lock before touching the mirror row when it is bound
    // to Live. This keeps the lock order consistent with an overlapping start attachment.
    const state = type === 'openre.session.ended' ? 'ended' : 'failed';
    const owner = known?.stream_id ? await db.get('SELECT user_id FROM streams WHERE id = ?', [known.stream_id]) : null;
    async function recordEnd() {
        const latest = owner ? await db.get('SELECT * FROM openre_sessions WHERE session_id = ?', [sessionId]) : known;
        if (latest && latest.revision >= revision) return { outcome: 'stale' };
        const streamId = latest ? latest.stream_id : null;
        await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, ended_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ov_now())
            ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, revision = excluded.revision, ended_at = excluded.ended_at, updated_at = ov_now()`,
        [sessionId, latest ? latest.managed_stream_id : slotRef(p), streamId, state, revision, toSqlTime(p.ended_at)]);
        if (!streamId) return { outcome: 'recorded' };
        const row = await db.getStreamById(streamId);
        if (row && row.is_live) await db.endStream(streamId, 'ingest_ended');
        return {
            outcome: 'ended',
            after: async () => {
                // Its recording is OpenRestream's; file it under the stream for the replay (server/openre/recording-link.js).
                await require('./recording-link').linkSession({ session_id: sessionId, stream_id: streamId }).catch(() => {});
                try { await db.computeAndCacheStreamAnalytics(streamId); } catch { /* */ }
                try { require('../streaming/broadcast-server').endStream(streamId); } catch { /* */ }
                // What Live's own RTMP unpublish stops (server/index.js): the RS bridge, chat relays, AI bots.
                try { require('../integrations/robotstreamer-service').stopForStream(streamId); } catch { /* */ }
                try { require('../integrations/chat-relay-service').stopForStream(streamId); } catch { /* */ }
                try { require('../integrations/ai-chatbot-service').stopForStream(streamId); } catch { /* */ }
                console.log(`[OpenRestream] session ${sessionId} ${state}: stream ${streamId} ended`);
            },
        };
    }
    return owner ? db.withBroadcastLifecycle(owner.user_id, recordEnd) : recordEnd();
}

/** Express handler for POST /internal/openre-events (needs req.rawBody from express.json verify). */
async function webhookHandler(req, res) {
    const secret = process.env.OPENRE_EVENTS_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'OPENRE_EVENTS_SECRET is not set' });
    const { parseDelivery } = require('openvibe-sdk/events');
    // Signature v2 only: HMAC over "<t>.<raw body>" with t within ±300 s; a v1-only (v2 stripped) or stale delivery is refused.
    const delivery = parseDelivery(req.rawBody, req.headers, secret, { requireV2: true });
    if (!delivery) return res.status(401).json({ error: 'bad signature' });
    // Signed but unusable (no event_id): acknowledge so it is not redelivered forever.
    if (!delivery.event || !delivery.event.event_id) return res.status(204).end();
    let result;
    try {
        let after = null;
        result = await ensureInbox().once(CONSUMER, delivery.event.event_id, async () => {
            const r = await apply(delivery.event);
            after = r.after || null;
            return r.outcome;
        });
        if (!result.duplicate && after) { try { await after(); } catch (e) { console.warn('[OpenRestream] post-commit step failed:', e.message); } }
    } catch (err) {
        console.error('[OpenRestream] event apply failed:', err.message);
        return res.status(500).json({ error: 'apply failed' }); // Events retries
    }
    return res.status(204).end();
}

/** Stream id → the mirrored OpenRestream session (or null). */
async function sessionForStream(streamId) {
    try { return await db.get('SELECT * FROM openre_sessions WHERE stream_id = ? ORDER BY updated_at DESC LIMIT 1', [streamId]) || null; } catch { return null; }
}

// A WebRTC session's viewer signaling address, from OpenRestream's playback descriptor (wss://<its host>/w/<session id>,
// no key in it). Live's player joins it with the same sfu-viewer-* messages it speaks to /ws/broadcast (2026-11-30: a
// robot's camera on its owner's channel tried HTTP-FLV, which OpenRestream has only for RTMP, and never played).
const SIGNALING_RE = /^wss:\/\/[a-z0-9.-]+(:\d+)?\/w\/ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const signalCache = new Map();
async function signalingFor(streamId) {
    const s = await sessionForStream(streamId);
    if (!s || s.state !== 'live') return null;
    if (signalCache.has(s.session_id)) return signalCache.get(s.session_id);
    const pb = await client.playback(s.session_id).catch(() => null);
    const url = pb && pb.webrtc && SIGNALING_RE.test(String(pb.webrtc.signaling_url || '')) ? pb.webrtc.signaling_url : null;
    if (url) {
        signalCache.set(s.session_id, url);
        if (signalCache.size > 500) signalCache.delete(signalCache.keys().next().value);
    }
    return url;
}

/** Does OpenRestream hold a live ingest for this stream (confirmed recently)? Used by Live's stale cleanup. */
async function hasLiveSession(streamId) {
    try {
        return Boolean(await db.get(`SELECT 1 FROM openre_sessions WHERE stream_id = ? AND state = 'live'
            AND confirmed_at > datetime('now', '-${CONFIRM_WINDOW_MIN} minutes')`, [streamId]));
    } catch { return false; }
}

/** Does OpenRestream own this stream at all (so Live must not start its own restream/recording for it)? */
async function ownsStream(streamId) {
    return Boolean(await sessionForStream(streamId));
}

// A session that ended before OpenRestream named its recording (the ended event can beat OpenRestream's own
// recording row) is asked again for a quarter of an hour, so its replay is linked without waiting for a restart.
const RELINK_MIN = 15;
const RELINK_BATCH = 50;
const relinkAsked = new Map();
let relinking = false;
async function relinkRecent() {
    if (relinking) return;
    relinking = true;
    try {
        const link = require('./recording-link');
        const rows = await db.all(`SELECT session_id, stream_id FROM openre_sessions WHERE stream_id IS NOT NULL
            AND state IN ('ended', 'failed', 'detached') AND updated_at > datetime('now', '-${RELINK_MIN} minutes') ORDER BY updated_at DESC LIMIT 2000`);
        const pending = rows.filter(r => !link.linked(r.session_id))
            .sort((a, b) => (relinkAsked.get(a.session_id) || 0) - (relinkAsked.get(b.session_id) || 0));
        const stillPending = new Set(pending.map(r => r.session_id));
        for (const id of relinkAsked.keys()) if (!stillPending.has(id)) relinkAsked.delete(id);
        for (const r of pending.slice(0, RELINK_BATCH)) {
            relinkAsked.set(r.session_id, Date.now());
            await link.linkSession(r);
        }
    } catch (err) { console.warn('[OpenRestream] recording relink failed:', err.message); }
    finally { relinking = false; }
}

async function reconcileOnce() {
    if (!client.enabled()) return 0;
    let rows = [];
    try { rows = await db.all("SELECT * FROM openre_sessions WHERE state = 'live'"); } catch { rows = []; }
    let n = 0;
    for (const r of rows) {
        // Live ended the row itself (End Stream, or stale cleanup while OpenRestream was unreachable):
        // stop tracking it rather than keeping a live mirror of an offline stream.
        const row = r.stream_id ? await db.getStreamById(r.stream_id) : null;
        if (row && !row.is_live) { await db.run("UPDATE openre_sessions SET state = 'detached', updated_at = ov_now() WHERE session_id = ?", [r.session_id]); continue; }
        let s;
        try { s = await client.getSession(r.session_id); } catch (err) {
            if (err.status === 404) s = null;
            else continue; // OpenRestream unreachable: keep the last known state (bounded by CONFIRM_WINDOW_MIN)
        }
        // A session OpenRestream no longer knows (the SDK answers null for a 404; older clients threw) has failed: without this
        // the row stayed 'live', ownsStream() stayed true and Live never took its own restream/recording back.
        if (!s) s = { state: 'failed', revision: r.revision + 1, ended_at: null };
        if (s.state === 'live' || s.state === 'starting') {
            await db.run("UPDATE openre_sessions SET confirmed_at = ov_now() WHERE session_id = ?", [r.session_id]);
            if (r.stream_id) await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ? AND is_live = 1', [r.stream_id]);
            // As soon as OpenRestream names its recording, the stream has one: replay, Clip button, auto-clips.
            if (r.stream_id) await require('./recording-link').linkSession(r, s).catch(() => {});
        } else if (['ending', 'ended', 'failed'].includes(s.state)) {
            const event = { source: 'openre', event_type: `openre.session.${s.state === 'failed' ? 'failed' : 'ended'}`, subject: { type: 'ingest_session', id: r.session_id, revision: Math.max(Number(s.revision) || 0, r.revision + 1) }, payload: { session_id: r.session_id, ended_at: s.ended_at } };
            const out = await db.getDb().tx(async () => await apply(event));
            if (out.after) out.after();
            n++;
        }
    }
    await relinkRecent();
    return n;
}

function start() {
    if (timer || !client.enabled()) return;
    timer = setInterval(() => { reconcileOnce().catch(err => console.warn('[OpenRestream] reconcile failed:', err.message)); }, RECONCILE_MS);
    if (timer.unref) timer.unref();
    // Recordings made before Live filed them (server/openre/recording-link.js), once, a minute after boot.
    backfillTimer = setTimeout(() => { require('./recording-link').backfill().catch(err => console.warn('[OpenRestream] recording backfill failed:', err.message)); }, 60000);
    if (backfillTimer.unref) backfillTimer.unref();
}

function stop() { if (timer) clearInterval(timer); timer = null; if (backfillTimer) clearTimeout(backfillTimer); backfillTimer = null; }
function _reset() { stop(); inbox = null; relinkAsked.clear(); }

module.exports = { apply, webhookHandler, sessionForStream, signalingFor, hasLiveSession, ownsStream, reconcileOnce, start, stop, CONSUMER, _reset };
