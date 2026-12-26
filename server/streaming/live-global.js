'use strict';
/**
 * live-global.js — Live's global chat hears who went live (plan 2026-11-13 §H item 14: "Live's global chat shows Live's
 * own activity (go-live, past broadcasts, new VODs from Live streams only)"; the recordings are vod-notify.js).
 *
 * A stream that goes live (live-events.js announceGoLive, not a quick reconnect within the hour) is looked at again a
 * minute later; if it is still live, one line goes to global chat, the same row the channel's own chat gets:
 *
 *   🔴 <name> is live. Share the stream: https://openvibe.live/@<name>
 *
 * with metadata { kind: 'live_link', url }, which public/js/chat.js draws as the go-live card (Watch).
 *
 * Not said: a stream gone again within the minute (a test, a reconnect's sliver), an 18+ stream (the stream's flag or
 * the channel's forced one), a banned account's, or an agent stream's (its owner chooses who sees it). Global chat
 * hears a channel at most once in 30 minutes and ten go-lives an hour in all. Said once: Chat keeps the line's key
 * (live:link:<broadcast id>:global).
 *
 * One attempt per broadcast: a resumed part or a restart asks again and gets the same attempt. Only Chat's persisted
 * id is a post; an unanswered send is retried (RETRY_MS) under the same key until Chat acknowledges it, refuses it for
 * good, or the broadcast's 30-minute window (from its go-live) closes. The settled attempt is recorded on the
 * broadcast's root row (broadcast_global_settled_at, migration 0090), so a restart recovers only unsettled ones
 * (recover()) and an expired broadcast stays expired.
 */

const DELAY_MS = 60 * 1000;
const GLOBAL_GAP_MS = 30 * 60 * 1000;
const GLOBAL_PER_HOUR = 10;
// One attempt per broadcast, open for this long from the broadcast's go-live (its root row's broadcast_announced_at,
// or the first schedule when the row has none). The window is fixed: later schedules never extend it.
const ATTEMPT_TTL_MS = 30 * 60 * 1000;
// An unacknowledged send (Chat unavailable, 5xx, no id) is retried on these delays, the last one repeating, until Chat
// acknowledges it, refuses it for good, or the window closes: at most a dozen tries in the 30 minutes.
const RETRY_MS = [30_000, 60_000, 120_000, 300_000];
// A settled attempt is remembered this long in memory; the root row's broadcast_global_settled_at keeps it after that.
const SETTLED_KEEP_MS = 6 * 3600_000;
// Settled for good: Live's own refusals, Chat's final refusal, a key Chat already holds, and the closed window.
const TERMINAL_WHY = new Set(['18+', 'banned', 'an agent stream', 'no name', 'no id', 'heard lately', 'the hour is full', 'refused', 'already said', 'expired', 'settled']);
const TRANSIENT_STATUS = new Set([404, 408, 425, 429]);

/** Chat's answer to the line → 'ack' | 'duplicate' | 'refused' | 'failed'. Only a persisted id is an acknowledgement. */
function deliveryOutcome(result) {
    if (typeof result === 'number') return Number.isFinite(result) && result > 0 ? 'ack' : 'failed';
    if (!result || typeof result !== 'object') return 'failed';
    const data = result.data && typeof result.data === 'object' ? result.data : null;
    const id = result.id != null ? result.id : (data && data.ok !== false ? data.id : null);
    if (result.ok !== false && id != null) return 'ack';
    const status = Number(result.status);
    if (status === 409) return 'duplicate';   // the broadcast's key already holds its line (another body): said once
    if (result.terminal === true || (status >= 400 && status < 500 && !TRANSIENT_STATUS.has(status))) return 'refused';
    return 'failed';
}

/** 'YYYY-MM-DD HH:MM:SS' (ov_now, UTC) or ISO → ms. */
function stampMs(v) {
    if (!v) return NaN;
    const s = String(v);
    return new Date(/^\d{4}-\d{2}-\d{2} /.test(s) ? `${s.replace(' ', 'T')}Z` : s).getTime();
}
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function createLiveGlobal({ db, deliver, base = 'https://openvibe.live', now = () => Date.now(), log = console, delayMs = DELAY_MS, setTimer = setTimeout } = {}) {
    const lastByChannel = new Map();   // channel user id → when it last went to global chat
    let times = [];                    // when each go-live of the last hour went to global chat
    const attempts = new Map();        // broadcast key → its one attempt (pending, retrying, or settled)
    const attemptKey = (streamId, broadcastId) => {
        const b = Number(broadcastId);
        if (Number.isSafeInteger(b) && b > 0) return b;
        const id = Number(streamId);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    };
    function pruneAttempts(t) {
        for (const [key, state] of attempts) if (state.settled && t - state.settledAt >= SETTLED_KEEP_MS) attempts.delete(key);
    }
    const warn = (m) => { if (log && log.warn) log.warn(m); };

    const SELECT = `SELECT s.id, s.user_id, s.is_live, s.ended_at, s.is_nsfw, s.thumbnail_url, s.title, s.broadcast_id, COALESCE(ms.kind, 'normal') AS slot_kind, (s.kept_unlisted OR COALESCE(ms.unlisted, false)) AS unlisted,
            u.username, u.display_name, u.is_banned, COALESCE(c.force_nsfw, 0) AS force_nsfw,
            (SELECT min(la.subject_id) FROM linked_accounts la WHERE la.service = 'network' AND la.user_id = u.id HAVING count(*) = 1) AS subject_id
        FROM streams s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        LEFT JOIN channels c ON c.user_id = s.user_id`;

    /** The stream as it is now: the live part of this broadcast (a resumed part inside grace), live, 18+, banned, agent slot, unlisted. */
    async function current(streamId, broadcastId = null) {
        const own = await db.get(`${SELECT} WHERE s.id = ?`, [streamId]);
        const chain = Number(broadcastId || (own && own.broadcast_id)) || null;
        if (chain && chain !== Number(streamId) || (own && !Number(own.is_live) && chain)) {
            const live = await db.get(`${SELECT} WHERE (s.broadcast_id = ? OR s.id = ?) AND s.is_live = 1 AND s.ended_at IS NULL ORDER BY s.id DESC LIMIT 1`, [chain, chain]);
            if (live) return live;
        }
        return own;
    }

    /** → { posted: boolean, why? } */
    async function post(streamId, broadcastId = null) {
        const id = Number(streamId);
        if (!Number.isSafeInteger(id) || id <= 0) return { posted: false, why: 'no id' };
        const s = await current(id, broadcastId);
        const keyBroadcast = Number(broadcastId || (s && s.broadcast_id)) || id;
        if (!s) return { posted: false, why: 'no stream' };
        if (!Number(s.is_live) || s.ended_at) return { posted: false, why: 'not live any more' };
        if (Number(s.is_nsfw) || Number(s.force_nsfw)) return { posted: false, why: '18+' };
        if (Number(s.is_banned)) return { posted: false, why: 'banned' };
        if (s.slot_kind === 'agent') return { posted: false, why: 'an agent stream' };
        if (s.unlisted) return { posted: false, why: 'unlisted' };
        if (!s.username) return { posted: false, why: 'no name' };
        const t = now();
        times = times.filter((x) => t - x < 3600_000);
        if (t - (lastByChannel.get(s.user_id) || 0) < GLOBAL_GAP_MS) return { posted: false, why: 'heard lately' };
        if (times.length >= GLOBAL_PER_HOUR) return { posted: false, why: 'the hour is full' };
        const url = `${String(base).replace(/\/+$/, '')}/@${encodeURIComponent(s.username)}`;
        const name = String(s.display_name || s.username).replace(/\s+/g, ' ').trim().slice(0, 60) || s.username;
        // The card's picture: the stream's first frame, kept 30 days (12-16: a live frame named here is replaced within
        // minutes, and the card showed an empty box); the address answers with the frame now until the first is kept.
        // Build the card for the live part actually chosen (a resumed part's own first frame, never the ended one's).
        const thumb = `${String(base).replace(/\/+$/, '')}/api/thumbnails/first-${s.id}.jpg`;
        try {
            const result = await deliver({
                user_id: null, username: 'OpenVibe.Live', message: `\u{1F534} ${name} is live. Share the stream: ${url}`.slice(0, 480),
                // 12-16 (the owner: "it just says 'openvibe.live is live' incorrectly"): the line is posted by OpenVibe.Live, so
                // the card reads the streamer's name and the stream's title from here.
                message_type: 'system', metadata: { kind: 'live_link', url, thumb, name, username: s.username, streamer_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s.subject_id || '')) ? s.subject_id : null, ...(s.title ? { title: String(s.title).replace(/\s+/g, ' ').trim().slice(0, 140) } : {}) }, is_global: true, key: `live:link:${keyBroadcast}:global`,
            });
            // Only Chat's persisted id is a post. A key Chat already holds (409) or a final refusal settles the attempt
            // without counting; anything else (null, no id, 5xx, unreachable) is retried under the same key.
            const outcome = deliveryOutcome(result);
            if (outcome === 'duplicate') return { posted: false, why: 'already said' };
            if (outcome === 'refused') return { posted: false, why: 'refused' };
            if (outcome !== 'ack') return { posted: false, why: 'delivery failed' };
            lastByChannel.set(s.user_id, t);
            times.push(t);
            return { posted: true };
        } catch (e) {
            warn(`[LiveGlobal] go-live line for stream ${id} failed: ${e.message}`);
            return { posted: false, why: 'delivery failed' };
        }
    }

    /** The broadcast's durable record (its root row): when it went live, and whether its attempt already settled. */
    async function record(key) {
        try { return (await db.get('SELECT broadcast_announced_at, broadcast_global_settled_at FROM streams WHERE id = ?', [key])) || null; }
        catch (e) { warn(`[LiveGlobal] broadcast ${key}: ${e.message}`); return null; }
    }

    async function settle(key, state, why) {
        state.settled = true;
        state.settledAt = now();
        state.why = why;
        state.retries = 0;
        state.rerun = 0;
        if (state.timer) state.token++;   // a retry armed earlier never runs
        state.timer = null;
        try {
            await db.run('UPDATE streams SET broadcast_global_settled_at = ov_now(), broadcast_global_outcome = ? WHERE id = ? AND broadcast_global_settled_at IS NULL', [why, key]);
        } catch (e) { warn(`[LiveGlobal] broadcast ${key} settled (${why}) but not recorded: ${e.message}`); }
    }

    function arm(key, state, ms) {
        const token = ++state.token;
        const timer = setTimer(() => runAttempt(key, state, token), ms);
        state.timer = timer;
        if (timer && typeof timer.unref === 'function') timer.unref();
        return timer;
    }

    /** Look at the stream again in a minute, and say it in global chat if it is still live. Null when the broadcast's
     *  attempt is settled (said, refused, expired). */
    function schedule(streamId, broadcastId = null) {
        const id = Number(streamId);
        const key = attemptKey(streamId, broadcastId);
        if (!Number.isSafeInteger(id) || id <= 0 || key == null) return null;
        const t = now();
        pruneAttempts(t);
        let state = attempts.get(key);
        if (state) {
            if (state.settled) return null;
            if (state.expiresAt <= t) { void settle(key, state, 'expired'); return null; }
            state.streamId = id;
            if (state.running) { state.rerun = id; return state.timer; }
            if (state.timer) return state.timer;   // pending or retrying: the same attempt
        } else {
            state = { expiresAt: t + ATTEMPT_TTL_MS, anchored: false, settled: false, settledAt: 0, why: null, running: false, timer: null, rerun: 0, retries: 0, token: 0, streamId: id };
            attempts.set(key, state);
        }
        return arm(key, state, delayMs);
    }

    async function runAttempt(key, state, token) {
        if (state.token !== token || attempts.get(key) !== state || state.settled) return null;
        state.timer = null;
        state.running = true;
        let result;
        try {
            const rec = await record(key);
            const at = stampMs(rec && rec.broadcast_announced_at);
            if (!state.anchored && Number.isFinite(at)) { state.expiresAt = at + ATTEMPT_TTL_MS; state.anchored = true; }
            if (rec && rec.broadcast_global_settled_at) result = { posted: false, why: 'settled' };   // another process, or before a restart
            else if (state.expiresAt <= now()) result = { posted: false, why: 'expired' };
            else result = await post(state.streamId, key);
        } catch (e) {
            warn(`[LiveGlobal] ${e.message}`);
            result = { posted: false, why: 'delivery failed' };
        }
        state.running = false;
        if (result.posted) { await settle(key, state, 'posted'); return result; }
        if (TERMINAL_WHY.has(result.why)) {
            if (result.why === 'settled') { state.settled = true; state.settledAt = now(); state.why = 'settled'; state.rerun = 0; }
            else await settle(key, state, result.why);
            return result;
        }
        if (state.expiresAt <= now()) { await settle(key, state, 'expired'); return result; }
        if (result.why === 'delivery failed') {
            // Bounded retry of the same attempt and key until Chat acknowledges, refuses for good, or the window closes.
            const ms = RETRY_MS[Math.min(state.retries, RETRY_MS.length - 1)];
            state.retries++;
            if (state.rerun) { state.streamId = state.rerun; state.rerun = 0; }
            arm(key, state, ms);
            return result;
        }
        // Nothing live at the check: wait for a resumed part (or a restart's recovery) to ask again.
        if (state.rerun) {
            state.streamId = state.rerun;
            state.rerun = 0;
            arm(key, state, delayMs);
        }
        return result;
    }

    /**
     * After a restart, the pending timers are gone: every broadcast still live, gone live within the window and not
     * settled gets its attempt back (schedule keeps one per broadcast, so running it again is harmless). → how many.
     */
    async function recover({ limit = 200 } = {}) {
        let rows = [];
        try {
            rows = await db.all(`SELECT s.id, r.id AS broadcast_id FROM streams s
                JOIN streams r ON r.id = COALESCE(s.broadcast_id, s.id)
                WHERE s.is_live = 1 AND s.ended_at IS NULL
                  AND r.broadcast_announced_at IS NOT NULL AND r.broadcast_announced_at > ?
                  AND r.broadcast_global_settled_at IS NULL
                ORDER BY s.id DESC LIMIT ?`, [stamp(now() - ATTEMPT_TTL_MS), limit]);
        } catch (e) { warn(`[LiveGlobal] recovery: ${e.message}`); return 0; }
        const seen = new Set();
        let armed = 0;
        for (const r of rows) {
            const key = Number(r.broadcast_id);
            if (seen.has(key)) continue;   // the newest live part speaks for its broadcast
            seen.add(key);
            const before = attempts.get(key);
            const pending = before && (before.timer || before.running);
            if (schedule(r.id, key) && !pending) armed++;
        }
        return armed;
    }

    return { post, schedule, recover, _attempts: attempts };
}

let _default = null;
/** The service's own instance: the database, Chat's delivery and the public address. */
function schedule(streamId, broadcastId = null) {
    if (!_default) {
        let base = 'https://openvibe.live';
        try { base = String(require('../config').baseUrl || base); } catch { /* the public address */ }
        _default = createLiveGlobal({ db: require('../db/database'), deliver: (b) => require('../chat/chat-delivery').messageOutcome(b), base });
    }
    return _default.schedule(streamId, broadcastId);
}
/** The service's own instance recovers the attempts a restart dropped (live-events.js start(), not in a drill). */
function recover(opts) {
    if (!_default) schedule(0);   // builds the instance; an id of 0 schedules nothing
    return _default.recover(opts);
}

module.exports = { createLiveGlobal, schedule, recover, deliveryOutcome, DELAY_MS, GLOBAL_GAP_MS, GLOBAL_PER_HOUR, ATTEMPT_TTL_MS, RETRY_MS };
