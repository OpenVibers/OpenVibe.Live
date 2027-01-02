'use strict';
/**
 * OpenVibe.Tips → Live: announce a settled tip in the creator's Live chat (Tips' live-chat
 * delivery adapter, roadmap Wave 9). The money already moved in OpenVibe.Billing; this route only
 * does what the tail of POST /api/funds/donate does after the balance changed.
 *
 *   POST /internal/tips/deliveries      capability live.tips_delivery.write (Network service token,
 *                                       audience openvibe.live; loopback-only like every /internal route)
 *   Idempotency-Key: <interaction id>:<effect>   a repeat answers the first result and does nothing,
 *                                       across restarts too: keys and their answers are kept in the
 *                                       tips_deliveries table for 7 days (pruned hourly). A repeat
 *                                       while the first is still running answers 409 (Tips retries).
 *   body { delivery_id, effect, test, creator: { type, id: usr_… }, supporter: { name, subject? },
 *          interaction: { id, kind, amount, currency, message }, text, tts?: { text, voice },
 *          media?: { url }, highlight_seconds?, target?: { service: 'live', type: 'stream', id } }
 *   → 200 { ok: true, ref }   404 creator has no Live channel (permanent)   409 not yet (retried)
 *     422 refused for good (permanent)   503 Live failed on its side (retried)
 *
 *   chat_line | paid_message  donation event to the channel room + global, saved as a 'donation'
 *                             chat message (metadata.source 'tips'), the donation alert sound; a Vibes
 *                             amount (not a test) advances the channel's donation goal (goal-update,
 *                             "Goal reached" line and sound, monetization/goal-announce.js)
 *   tts                       a `tts` line in the channel, which Chat reads aloud
 *   media_request             into the media queue at cost 0 — Billing charged it, Tips holds the record. The
 *                             requester is the supporter's Live account (supporter.subject, a usr_… id or a
 *                             SubjectRef); none, the channel's requests (or live-stream requests) off, a link the
 *                             queue cannot take or one too long answers 422 and queues nothing. The tip is already
 *                             paid, so what clears by itself is not final: the supporter at the channel's per-viewer
 *                             limit, or the video already queued or playing on the channel, answers 409 and Tips
 *                             retries later (the claim is given back, so the retry runs again)
 */
const express = require('express');
const db = require('../db/database');
const delivery = require('../chat/chat-delivery');
const { guard } = require('../net/service-guard');
const { announceGoal } = require('../monetization/goal-announce');

const router = express.Router();
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

// ── Idempotency store (a Live restart does not forget a delivery) ──────────────
const KEEP_DAYS = 7;            // Tips retries within minutes; a week is ample and stays small
const CLAIM_STALE_MS = 120000;  // a claim this old was left by a crash: the next retry takes it over
const PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastPrune = 0;

/** Delete answers older than KEEP_DAYS. Returns how many rows went. */
async function prune({ force = false } = {}) {
    if (!force && Date.now() - lastPrune < PRUNE_EVERY_MS) return 0;
    lastPrune = Date.now();
    return (await db.getDb().prepare(`DELETE FROM tips_deliveries WHERE created_at < datetime('now', ?)`).run(`-${KEEP_DAYS} days`)).changes;
}

/**
 * Claim a key before running its effect: { done: response } for a key already answered,
 * { busy: true } while another request runs it, { claimed: true, gen } when this request may run it.
 * gen is the claim's claimed_at: a claim taken over after CLAIM_STALE_MS gets a new one, and only the
 * request holding the current gen may store the answer or give the key back (owns/store/release).
 */
async function claim(key, effect) {
    const d = db.getDb();
    const now = Date.now();
    if ((await d.prepare("INSERT INTO tips_deliveries (idempotency_key, effect, state, claimed_at) VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING").run(key, effect || null, now)).changes) {
        return { claimed: true, gen: now };
    }
    const row = await d.prepare('SELECT * FROM tips_deliveries WHERE idempotency_key = ?').get(key);
    if (!row) return await claim(key, effect);   // pruned or released in between
    if (row.state === 'done') return { done: JSON.parse(row.response_json || '{}') };
    if (now - row.claimed_at < CLAIM_STALE_MS) return { busy: true };
    const took = (await d.prepare("UPDATE tips_deliveries SET claimed_at = ? WHERE idempotency_key = ? AND state = 'pending' AND claimed_at = ?").run(now, key, row.claimed_at)).changes;
    return took ? { claimed: true, gen: now } : { busy: true };
}

/** This request's claim was taken over by a later one (it ran past CLAIM_STALE_MS): it changes nothing more. */
class LostClaim extends Error {}

/**
 * Inside a transaction: lock this request's claim row, still pending under its gen, until the transaction ends, so a
 * takeover waits for it (and then finds it done). Throws LostClaim when the claim was taken over or answered already.
 */
async function owns(key, gen) {
    const row = await db.getDb().prepare("SELECT idempotency_key FROM tips_deliveries WHERE idempotency_key = ? AND state = 'pending' AND claimed_at = ? FOR UPDATE").get(key, gen);
    if (!row) throw new LostClaim('the claim was taken over');
}

/** A failed attempt gives the key back, so Tips' retry runs it again: only its own claim, never a later owner's. */
async function release(key, gen) {
    await db.getDb().prepare("DELETE FROM tips_deliveries WHERE idempotency_key = ? AND state = 'pending' AND claimed_at = ?").run(key, gen);
}

/** The Live user id for a Network subject: a usr_… id, or a SubjectRef { type: 'user', id } as Tips sends the supporter. */
async function channelUserId(subject) {
    const id = subject && typeof subject === 'object' ? subject.id : subject;
    if (!SUBJECT_RE.test(String(id || ''))) return null;
    const row = await db.getDb().prepare("SELECT user_id FROM linked_accounts WHERE service = 'network' AND subject_id = ? ORDER BY id DESC LIMIT 1").get(id);
    return row ? row.user_id : null;
}

async function streamIdFor(target, userId) {
    if (target && target.service === 'live' && target.type === 'stream') {
        const s = await db.getStreamById(Number(target.id));
        if (s && s.user_id === userId && s.is_live) return s.id;
    }
    const live = await db.getStreamByUserId(userId);
    return live ? live.id : null;
}

/** Store the answer under this request's own claim; a claim taken over in between throws LostClaim. */
async function store(key, gen, out) {
    const r = await db.getDb().prepare("UPDATE tips_deliveries SET state = 'done', response_json = ? WHERE idempotency_key = ? AND state = 'pending' AND claimed_at = ?").run(JSON.stringify(out), key, gen);
    if (!r || !r.changes) throw new LostClaim('the claim was taken over');
}

async function remember(key, gen, out) {
    await store(key, gen, out);
    try { await prune(); } catch (e) { console.warn('[Tips delivery] prune:', e.message); }
    return out;
}

router.post('/deliveries', guard('live.tips_delivery.write'), express.json({ limit: '32kb' }), async (req, res) => {
    const key = String(req.get('idempotency-key') || '');
    if (!/^[A-Za-z0-9_:.-]{8,200}$/.test(key)) return res.status(400).json({ error: 'Idempotency-Key required' });
    const b = req.body || {};
    const c = await claim(key, b.effect);
    if (c.done) return res.json(c.done);
    if (c.busy) return res.status(409).json({ error: 'this delivery is already running; retry shortly' });
    // Every answer but a stored 200 gives the claim back (Tips retries 409 and 5xx).
    res.on('finish', () => { if (res.statusCode !== 200) release(key, c.gen).catch((e) => console.warn('[Tips delivery] release:', e.message)); });
    const i = b.interaction || {};
    const userId = await channelUserId(b.creator && b.creator.id);
    if (!userId) return res.status(404).json({ error: 'this creator has no Live channel' });
    const streamId = await streamIdFor(b.target, userId);
    const name = String((b.supporter && b.supporter.name) || 'Someone').slice(0, 80);
    // null = the supporter hid the amount (Tips privacy.hide_amount): it stays null all the way to the chat line.
    const amount = i.amount == null ? null : Math.max(0, Math.round(Number(i.amount) || 0));
    const message = String(i.message || '').slice(0, 500);
    try {
        if (b.effect === 'chat_line' || b.effect === 'paid_message') {
            const event = {
                type: 'donation', username: name, user_id: null, avatar_url: null, amount, message, timestamp: new Date().toISOString(),
                source: 'tips', paid_message: b.effect === 'paid_message', highlight_seconds: Number(b.highlight_seconds) || 0,
            };
            const line = {
                stream_id: streamId, channel_user_id: userId, user_id: null, username: name,
                message: String(b.text || `${name} ${amount == null ? 'sent a tip' : `tipped ${require('../monetization/vibes-scale').text(amount, await require('../monetization/vibes-scale').current())} Vibes`}${message ? ': ' + message : ''}`).slice(0, 1000),
                message_type: 'donation',
                metadata: { kind: 'donation', amount, message, username: name, source: 'tips', interaction_id: i.id || null, paid_message: event.paid_message, highlight_seconds: event.highlight_seconds, test: !!b.test },
            };
            // Chat persists the line and shows it in the channel and global chat; Tips' key is the operation's key.
            const chatMessageId = await delivery.message({ ...line, mirror: true, key: `tips:${key}` });
            if (!chatMessageId) throw new Error('Chat did not acknowledge the tip message');
            if (!b.test) {
                const supporterId = await channelUserId(b.supporter && b.supporter.subject);
                await require('../monetization/channel-tips').record({ toUserId: userId, fromUserId: supporterId, username: name, streamId, amount, source: 'tips', ref: `tips:${key}` });
            }
            // Keyed: a retry after a 503 below sends the sound again, and Chat plays one key once.
            await require('../monetization/alerts').playAlertSound(userId, streamId, 'donation', { key: `tips:${key}:alert` });
            // The overlay alert feed: "X tipped 500 Vibes: message". A tip whose amount the supporter
            // hid carries no amount, and so does a tip in any currency but Vibes (its minor units are not
            // something the overlay can name; Tips sends "vibes-bits" today).
            try {
                await require('../overlay/overlay-alerts').emit({
                    streamerId: userId,
                    kind: 'tip',
                    who: { name, avatar: null },
                    amount: amount == null || !/^vibes/i.test(String(i.currency || 'vibes')) ? null : { value: amount, unit: 'vibes' },
                    text: message || null,
                    naturalKey: `tips:${key}`,
                });
            } catch (e) { console.warn('[Tips delivery] overlay alert:', e.message); }
            // A settled tip in Vibes counts toward the channel's donation goal, like an on-site donation (a test, or a
            // tip whose amount the supporter hid, does not). The goal and the stored answer commit together: a failure
            // between them answers 503, Tips retries under the same key, and the retry must not count the tip twice. The
            // goal has its own savepoint, so a goal that fails leaves the answer to be stored (as before, it is skipped).
            const toGoal = !b.test && amount > 0 && /^vibes/i.test(String(i.currency || 'vibes'));
            // The claim is checked and locked first: a request whose claim a later one took over (it ran past
            // CLAIM_STALE_MS) moves no goal, and the later one waits for it instead of counting the tip beside it.
            const { out, goalResult } = await db.tx(async () => {
                await owns(key, c.gen);
                let moved = null;
                if (toGoal) {
                    try { moved = await db.tx(() => require('../monetization/vibes').applyDonationToGoal(userId, amount, null)); } catch (e) { console.warn('[Tips delivery] goal:', e.message); }
                }
                const goal = moved && moved.goal ? { id: moved.goal.id, reached: !!moved.reached } : null;
                const done = { ok: true, ref: { chat_message_id: chatMessageId, ...(goal ? { goal } : {}) } };
                await store(key, c.gen, done);
                return { out: done, goalResult: moved };
            });
            // Told once it is committed (Chat keys the "Goal reached" line too).
            if (goalResult) {
                try { await announceGoal({ userId, streamId, goalResult, by: name, key: `tips:${key}:goal` }); } catch (e) { console.warn('[Tips delivery] goal:', e.message); }
            }
            try { await prune(); } catch (e) { console.warn('[Tips delivery] prune:', e.message); }
            return res.json(out);
        }
        if (b.effect === 'tts') {
            const text = String((b.tts && b.tts.text) || '').slice(0, 1200);
            if (!text) return res.status(422).json({ error: 'no text' });
            // Chat's ingress speaks a persisted line: a `tts` line in the channel, read aloud under the same keys.
            const id = await delivery.message({
                stream_id: streamId, channel_user_id: userId, username: name, message: text, message_type: 'tts', source_platform: 'tips',
                tts: { identity_key: `tips:${i.id}`, key: `tips-${i.id}` }, key: `tips:${key}`,
            });
            if (!id) throw new Error('Chat did not acknowledge the TTS message');
            return res.json(await remember(key, c.gen, { ok: true, ref: { stream_id: streamId, chat_message_id: id } }));
        }
        if (b.effect === 'media_request') {
            const mq = require('../media/media-queue');
            const settings = await mq.getSettings(userId);
            // The channel's own rules hold for a paid tip too, as in addRequest: requests off, live streams off.
            if (!settings.enabled) return res.status(422).json({ error: 'Media requests are disabled for this channel' });
            // normalizeInput's refusals (a bad link, a provider the channel turned off, a link nothing can play) are final.
            let normalized;
            // A lookup that may still work later (a slow or failing site, a DNS timeout) is marked transient: 503, retried.
            try { normalized = await mq.normalizeInput(String((b.media && b.media.url) || ''), settings); } catch (e) { if (e && e.transient) throw e; return res.status(422).json({ error: e.message }); }
            const max = Number(settings.max_duration_seconds) || 600;
            if (Number.isFinite(normalized.duration_seconds) && normalized.duration_seconds > max) return res.status(422).json({ error: `longer than ${max} seconds` });
            if (normalized.isLive && !settings.allow_live) return res.status(422).json({ error: 'Live stream requests are disabled for this channel' });
            // The requester is the supporter's own Live account, found by their Network subject like the tip history's.
            const requesterId = await channelUserId(b.supporter && b.supporter.subject);
            if (!requesterId) return res.status(422).json({ error: 'the supporter has no Live account to request media with' });
            // The per-viewer limit counts the supporter's requests, paid with a tip or not (counted again below, as the row
            // is written, so two tips at once cannot both take the last slot).
            const maxPerUser = Number(settings.max_per_user || 3);
            const full = (n) => res.status(409).json({ error: `You already have ${n} active request(s) in queue`, retry: true });
            const mine = await db.countPendingMediaRequestsForUser(userId, requesterId);
            if (mine >= maxPerUser) return full(mine);
            // The channel already has this video queued or playing: it is not queued twice (also when two arrive at once,
            // below: migration 0097 keeps one).
            const already = 'That media is already in the queue';
            if (await db.findActiveMediaRequestByCanonicalUrl(userId, normalized.canonical_url)) return res.status(409).json({ error: already, retry: true });
            // Paid through OpenVibe.Billing and recorded by OpenVibe.Tips: Live charges nothing here (cost 0, 'free').
            // The row and the stored answer commit together: a retry after a failure in between would find its own
            // row "already in the queue", wait, and queue the video a second time once it played.
            // Admitted under the channel-and-viewer lock, with the claim checked and locked in the same transaction.
            const admitted = await db.admitMediaRequest({
                streamer_id: userId, stream_id: streamId || null, user_id: requesterId, username: name, input: String(b.media.url),
                canonical_url: normalized.canonical_url, embed_url: normalized.embed_url, provider: normalized.provider, title: normalized.title,
                thumbnail_url: normalized.thumbnail_url, duration_seconds: normalized.duration_seconds, cost: 0,
                currency: 'free', status: 'pending', charge_state: null,
            }, maxPerUser, async (id) => {
                await owns(key, c.gen);
                const done = { ok: true, ref: { media_request_id: id } };
                await store(key, c.gen, done);
                return done;
            });
            if (admitted.full) return full(admitted.count);
            if (admitted.duplicate) return res.status(409).json({ error: already, retry: true });
            const out = admitted.value;
            try { await prune(); } catch (e) { console.warn('[Tips delivery] prune:', e.message); }
            await mq.broadcastQueueUpdate(userId);
            return res.json(out);
        }
        return res.status(422).json({ error: `unknown effect ${b.effect}` });
    } catch (err) {
        // A later request took this claim over: it delivers (or has delivered) the tip; this one changed nothing that counts.
        if (err instanceof LostClaim) return res.status(409).json({ error: 'this delivery is already running; retry shortly' });
        // A database or upstream failure is Live's, not the tip's: Tips retries a 503 (a 422 would end a paid delivery).
        console.warn('[Tips delivery]', b.effect, err.message);
        return res.status(503).json({ error: 'Live could not deliver this now; retry shortly' });
    }
});

module.exports = router;
module.exports.prune = prune;
