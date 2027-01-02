'use strict';
/**
 * OpenRestream sessions → Live's `streams` table (roadmap Wave 7, ADR-009: Live observes sessions through
 * OpenRestream events and APIs). Watch pages, discovery, go-live notifications and analytics keep working
 * because an OpenRestream-ingested session becomes an ordinary live `streams` row.
 *
 *   POST /internal/openre-events   the endpoint of Live's OpenVibe.Events subscription (topic
 *                                  openre.session.*), signed with OPENRE_EVENTS_SECRET. Each event
 *                                  is applied exactly once (openvibe-sdk inbox, consumer
 *                                  'live-openre-mirror'), in revision order per session. openre.session.audience
 *                                  (each place's totals) goes to server/openre/audience-recap.js.
 *   reconcile (every 30 s)         mirrors live heartbeats and verifies a bounded page of recent detached ends.
 *                                  Detached verification never refreshes a heartbeat or revives a stream.
 *
 * Consent: a session is mirrored only when its slot is switched to OpenRestream on Live AND the OpenRestream
 * definition says mirror_to_live (plan §15.10 "explicit visibility and consent").
 */
const db = require('../db/database');
const client = require('./openre-client');
const { authorityOf } = require('./authority');
const reruns = require('./reruns');

const CONSUMER = 'live-openre-mirror';
const RECONCILE_MS = 30000;
// A mirrored session OpenRestream has not confirmed for this long is left to Live's stale cleanup.
const CONFIRM_WINDOW_MIN = 30;
const END_PROOF_BATCH = 4;
const endProofInFlight = new Map();
let detachedCursor = '';
let reconciling = false;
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

// All three OpenRestream workers report an accepted End request with this exact cause.
// Disconnects, lease loss and drain expiry remain resumable transport endings.
const isDeliberateEnd = (type, reason) => type === 'openre.session.ended' && reason === 'end_requested';

const sourceTime = (value) => { const d = value == null ? null : new Date(value); return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };

/**
 * Apply one event (inside the inbox transaction). Returns { outcome, after? } where after() runs
 * once the transaction committed (go-live notifications must not fire for a rolled-back row).
 */
async function apply(event) {
    const type = String(event && event.event_type || '');
    const p = event.payload || {};
    const sessionId = String(p.session_id || (event.subject && event.subject.id) || '');
    const revision = Number(event.subject && event.subject.revision) || 0;
    if (event.source !== 'openre' || (event.subject?.id && event.subject.id !== sessionId)) return { outcome: 'ignored' };
    // Each place's totals once a counted session ended: the stream's "who came from where" card (LIVE_AUDIENCE_RECAP).
    if (type === 'openre.session.audience') return require('./audience-recap').record(event);
    if (!/^openre\.session\.(started|ended|failed)$/.test(type) || !/^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(sessionId)) return { outcome: 'ignored' };
    const known = await db.get('SELECT * FROM openre_sessions WHERE session_id = ?', [sessionId]);
    if (known && known.revision >= revision) return { outcome: 'stale' };
    // Always on: OpenRestream playing recordings again is never a live stream here (no row, no announcement: reruns.js).
    if (type === 'openre.session.started' && reruns.isRerun(p)) return await reruns.started({ sessionId, revision, slotId: slotRef(p), payload: p });

    if (type === 'openre.session.started') {
        const slotId = slotRef(p);
        const slot = await db.lockManagedStreamPublication(slotId);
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
                    category: require('../streaming/category').pickedCategory(slot),   // null (nothing picked) → the AI's read shows
                    protocol: rowProtocol,
                    is_nsfw: slot.is_nsfw ? 1 : 0,
                })).lastInsertRowid);
                await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
                created = true;
            }
            await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, started_at, confirmed_at, updated_at)
                VALUES (?, ?, ?, 'live', ?, ?, ov_now(), ov_now())
                ON CONFLICT(session_id) DO UPDATE SET stream_id = excluded.stream_id, state = 'live', revision = excluded.revision, started_at = excluded.started_at, confirmed_at = ov_now(), updated_at = ov_now()`,
            [sessionId, slot.id, streamId, revision, sourceTime(p.started_at)]);
            // An attached Go Live reservation starts its public lifecycle only with this committed binding.
            // A new mirror row already queued its start, inside this same transaction.
            if (waiting) await db.confirmOpenrePublication(streamId);
            const ended = await db.endOtherLiveStreamsForSlot(slot.id, streamId);
            return {
                outcome: created ? 'created' : 'attached',
                after: async () => {
                    // Only remember committed rows, and retry independently of the inbox transaction.
                    void require('../streaming/first-media').note(streamId);
                    for (const sid of ended) { try { require('../streaming/broadcast-server').endStream(sid); } catch { /* */ } }
                    const stream = await db.getCurrentBroadcastAnnounceStream(streamId);
                    if (stream) {
                        const liveEvents = require('../streaming/live-events');
                        if (await require('../streaming/announce-gate').shouldAnnounceGoLive(stream, user)) {
                            try { liveEvents.announceGoLive(stream, user, { onlyCurrent: true }); } catch { /* */ }
                        }
                        void verifyPredecessor(stream).catch(logProofError);
                    }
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
        const saved = await db.run(`INSERT INTO openre_sessions (session_id, managed_stream_id, stream_id, state, revision, ended_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ov_now())
            ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, revision = excluded.revision, ended_at = excluded.ended_at, updated_at = ov_now()
            WHERE openre_sessions.revision < excluded.revision
              AND openre_sessions.stream_id IS NOT DISTINCT FROM excluded.stream_id
            RETURNING session_id`,
        [sessionId, latest ? latest.managed_stream_id : slotRef(p), streamId, state, revision, sourceTime(p.ended_at)]);
        if (!saved || (!saved.changes && !saved.lastInsertRowid)) return { outcome: 'stale' };
        if (!streamId) return { outcome: 'recorded' };
        const row = await db.getStreamById(streamId);
        const deliberate = isDeliberateEnd(type, p.end_reason);
        // If the heartbeat sweep got here first, endStream adds the deliberate boundary
        // without changing when the stream ended or its first recorded transport reason.
        if (row) await db.endStream(streamId, deliberate ? 'streamer' : 'ingest_ended');
        return {
            outcome: 'ended',
            after: async () => {
                void announceCurrentSuccessor(streamId).catch(logProofError);
                await finishMirror(sessionId, streamId, state);
            },
        };
    }
    const out = owner ? await db.withBroadcastLifecycle(owner.user_id, recordEnd) : await recordEnd();
    // A door session (OBS through OpenRestream's RTMP door) is not mirrored, but Live's feed of the stream reads it: once
    // this is committed, the feed forgets it (its places were ended there while OBS may stay connected).
    const feed = require('./live-feed');
    if (!feed.readsDoor(sessionId)) return out;
    return { ...out, after: async () => { feed.sessionEnded(sessionId); if (out.after) await out.after(); } };
}

async function finishMirror(sessionId, streamId, state) {
    // Its recording is OpenRestream's; file it under the stream for the replay (server/openre/recording-link.js).
    await require('./recording-link').linkSession({ session_id: sessionId, stream_id: streamId }).catch(() => {});
    try { await db.computeAndCacheStreamAnalytics(streamId); } catch { /* */ }
    try { require('../streaming/broadcast-server').endStream(streamId); } catch { /* */ }
    // What Live's own RTMP unpublish stops (server/index.js): chat relays, AI bots.
    try { require('../integrations/chat-relay-service').stopForStream(streamId); } catch { /* */ }
    try { require('../integrations/ai-chatbot-service').stopForStream(streamId); } catch { /* */ }
    console.log(`[OpenRestream] session ${sessionId} ${state}: stream ${streamId} ended`);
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

const logProofError = (err) => console.warn('[OpenRestream] End verification:', err.message);
const terminalState = (state) => state === 'ended' || state === 'failed';

async function announceIfConfirmed(streamId) {
    const stream = await db.getCurrentBroadcastAnnounceStream(streamId);
    if (!stream || stream.broadcast_announced_at) return;
    if (stream.broadcast_id == null) {
        const proof = await db.streamBroadcastProof(stream.id);
        if (!proof || proof.capped) return;
        if (proof.awaiting) { await verifyPredecessor(stream, proof); return; }
    }
    const owner = await db.getUserById(stream.user_id);
    if (owner) {
        const liveEvents = require('../streaming/live-events');
        if (await require('../streaming/announce-gate').shouldAnnounceGoLive(stream, owner)) await liveEvents.announceGoLive(stream, owner, { wakeUnannounced: true });
    }
}

// A recovered outcome can resolve the new part only while that part is still the current slot binding.
async function announceCurrentSuccessor(streamId) {
    const next = await db.get(`SELECT n.id FROM streams p JOIN streams n ON n.user_id = p.user_id
        AND n.managed_stream_id IS NOT DISTINCT FROM p.managed_stream_id
        WHERE p.id = ? AND n.id > p.id AND n.is_live = 1 AND n.broadcast_announced_at IS NULL
        AND (n.media_seen_at IS NOT NULL OR EXISTS (
            SELECT 1 FROM openre_sessions o WHERE o.stream_id = n.id AND o.state = 'live'))
        ORDER BY n.id DESC LIMIT 1`, [streamId]);
    if (next) await announceIfConfirmed(next.id);
}

/** Every mirror write takes the owner's lifecycle lock before locking the session row, like apply(). */
async function withSessionLifecycle(streamId, fn) {
    const owner = streamId ? await db.get('SELECT user_id FROM streams WHERE id = ?', [streamId]) : null;
    return owner ? db.withBroadcastLifecycle(owner.user_id, fn) : await db.getDb().tx(fn);
}

async function commitTerminal(r, s) {
    if (!s || s.id !== r.session_id || !terminalState(s.state) ||
        !Number.isSafeInteger(Number(s.revision)) || Number(s.revision) <= Number(r.revision)) return false;
    const out = await withSessionLifecycle(r.stream_id, async () => {
        // The network request can finish after a signed event or a new binding has committed.
        const bound = await db.get(`SELECT session_id FROM openre_sessions WHERE session_id = ?
            AND stream_id IS NOT DISTINCT FROM CAST(? AS bigint) AND revision = ? AND state IN ('live', 'detached') FOR UPDATE`,
        [r.session_id, r.stream_id, r.revision]);
        if (!bound) return null;
        return await apply({ source: 'openre', event_type: 'openre.session.' + s.state,
            subject: { type: 'ingest_session', id: r.session_id, revision: Number(s.revision) },
            payload: { session_id: r.session_id, ended_at: s.ended_at, end_reason: s.end_reason } });
    });
    if (out?.after) void out.after().catch(logProofError);
    return Boolean(out && (out.outcome === 'ended' || out.outcome === 'recorded'));
}

async function verifyDetached(r) {
    if (!client.enabled()) return false;
    if (endProofInFlight.has(r.session_id)) return await endProofInFlight.get(r.session_id);
    const check = (async () => {
        let s;
        try { s = await client.getSession(r.session_id); } catch { return false; }
        return await commitTerminal(r, s);
    })();
    endProofInFlight.set(r.session_id, check);
    try { return await check; } finally { endProofInFlight.delete(r.session_id); }
}

async function verifyPredecessor(stream, proof) {
    if (stream.broadcast_id != null) return;
    const prev = proof || await db.streamBroadcastProof(stream.id);
    if (prev?.awaiting) {
        await verifyDetached({ session_id: prev.openre_session_id, stream_id: prev.id, revision: prev.openre_revision });
    }
}

async function parkUnverified(r, endLocal = false) {
    const ended = await withSessionLifecycle(r.stream_id, async () => {
        const bound = await db.get(`UPDATE openre_sessions SET state = 'detached', updated_at = ov_now()
            WHERE session_id = ? AND stream_id IS NOT DISTINCT FROM CAST(? AS bigint) AND revision = ? AND state = 'live'
            RETURNING stream_id`, [r.session_id, r.stream_id, r.revision]);
        if (!bound?.stream_id || !endLocal) return null;
        const row = await db.getStreamById(bound.stream_id);
        if (!row?.is_live) return null;
        await db.endStream(bound.stream_id, 'ingest_ended');
        return bound.stream_id;
    });
    if (ended) void finishMirror(r.session_id, ended, 'detached').catch(logProofError);
}

async function recentDetached() {
    const rows = await db.all(`SELECT o.* FROM openre_sessions o JOIN streams s ON s.id = o.stream_id
        WHERE o.state = 'detached' AND o.session_id > ? AND s.is_live = 0 AND s.ended_at IS NOT NULL
        AND COALESCE(s.deliberate_end, 0) <> 1
        AND ov_ts(s.ended_at) > ov_ts(ov_now()) - INTERVAL '30 minutes'
        ORDER BY o.session_id LIMIT ?`, [detachedCursor, END_PROOF_BATCH]);
    // Rotate by session identity so persistently unproved earlier rows don't starve later ones.
    detachedCursor = rows.length === END_PROOF_BATCH ? rows.at(-1).session_id : '';
    return rows;
}

async function reconcileOnce() {
    if (!client.enabled() || reconciling) return 0;
    reconciling = true;
    try {
        const detached = await recentDetached();
        const live = await db.all("SELECT * FROM openre_sessions WHERE state = 'live'");
        let n = 0;
        for (const r of live) {
            const row = r.stream_id ? await db.getStreamById(r.stream_id) : null;
            if (row && !row.is_live) {
                if (Number(row.deliberate_end) !== 1 && await verifyDetached(r)) n++;
                else await parkUnverified(r);
                continue;
            }
            let s;
            try { s = await client.getSession(r.session_id); } catch (err) {
                if (err.status !== 404) continue; // an outage is not a terminal outcome
            }
            if (s && s.id !== r.session_id) continue;
            if (await commitTerminal(r, s)) { n++; continue; }
            // A missing lookup or 'ending' can stop playback, but doesn't prove how the part ended.
            if (!s || s.state === 'ending') { await parkUnverified(r, true); continue; }
            if (s.state === 'live' || s.state === 'starting') {
                const bound = await db.get(`UPDATE openre_sessions SET confirmed_at = ov_now()
                    WHERE session_id = ? AND stream_id IS NOT DISTINCT FROM CAST(? AS bigint) AND revision = ? AND state = 'live'
                    RETURNING stream_id`, [r.session_id, r.stream_id, r.revision]);
                if (!bound?.stream_id) continue;
                await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ? AND is_live = 1', [bound.stream_id]);
                await require('./recording-link').linkSession(r, s).catch(() => {});
                // Resolve a pending chain, or claim after a process stopped just after storing its ID.
                if (!row?.broadcast_announced_at) void announceIfConfirmed(bound.stream_id).catch(logProofError);
            }
        }
        const proofs = await Promise.all(detached.map(r => verifyDetached(r).catch(err => { logProofError(err); return false; })));
        await relinkRecent();
        await reruns.reconcile().catch(err => console.warn('[OpenRestream] rerun reconcile failed:', err.message));
        return n + proofs.filter(Boolean).length;
    } finally { reconciling = false; }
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
function _reset() { stop(); inbox = null; relinkAsked.clear(); detachedCursor = ''; }

module.exports = { apply, webhookHandler, sessionForStream, signalingFor, hasLiveSession, ownsStream, reconcileOnce, start, stop, CONSUMER, _reset };
