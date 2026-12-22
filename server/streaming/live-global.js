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
 * (live:link:<stream id>:global).
 */

const DELAY_MS = 60 * 1000;
const GLOBAL_GAP_MS = 30 * 60 * 1000;
const GLOBAL_PER_HOUR = 10;
const ATTEMPT_TTL_MS = 30 * 60 * 1000; // one pending attempt per broadcast; abandoned/ended broadcasts expire
const TERMINAL_WHY = new Set(['18+', 'banned', 'an agent stream', 'no name', 'no id', 'heard lately', 'the hour is full']);

function createLiveGlobal({ db, deliver, base = 'https://openvibe.live', now = () => Date.now(), log = console, delayMs = DELAY_MS, setTimer = setTimeout } = {}) {
    const lastByChannel = new Map();   // channel user id → when it last went to global chat
    let times = [];                    // when each go-live of the last hour went to global chat
    const attempts = new Map();        // broadcast key → one pending/settled go-live attempt across resumes
    const attemptKey = (streamId, broadcastId) => {
        const b = Number(broadcastId);
        if (Number.isSafeInteger(b) && b > 0) return b;
        const id = Number(streamId);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    };
    function pruneAttempts(t) {
        for (const [key, state] of attempts) if (state.expiresAt <= t) attempts.delete(key);
    }

    const SELECT = `SELECT s.id, s.user_id, s.is_live, s.ended_at, s.is_nsfw, s.thumbnail_url, s.title, s.broadcast_id, COALESCE(ms.kind, 'normal') AS slot_kind,
            u.username, u.display_name, u.is_banned, COALESCE(c.force_nsfw, 0) AS force_nsfw,
            (SELECT min(la.subject_id) FROM linked_accounts la WHERE la.service = 'network' AND la.user_id = u.id HAVING count(*) = 1) AS subject_id
        FROM streams s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        LEFT JOIN channels c ON c.user_id = s.user_id`;

    /** The stream as it is now: the live part of this broadcast (a resumed part inside grace), live, 18+, banned, agent slot. */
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
            // An unacknowledged Chat send (null/false/0/undefined; Chat unavailable or refused) is not a post:
            // do not count it or block the retry, and reuse the same key for Chat's dedupe.
            if (!result) return { posted: false, why: 'delivery failed' };
            lastByChannel.set(s.user_id, t);
            times.push(t);
            return { posted: true };
        } catch (e) {
            if (log && log.warn) log.warn(`[LiveGlobal] go-live line for stream ${id} failed: ${e.message}`);
            return { posted: false, why: 'delivery failed' };
        }
    }

    /** Look at the stream again in a minute, and say it in global chat if it is still live. */
    function schedule(streamId, broadcastId = null) {
        const id = Number(streamId);
        const key = attemptKey(streamId, broadcastId);
        if (!Number.isSafeInteger(id) || id <= 0 || key == null) return null;
        const t = now();
        let state = attempts.get(key);
        if (state && state.expiresAt <= t) {
            // The broadcast expired/ended/was abandoned before any resumed part came back; ignore stale schedules.
            attempts.delete(key);
            return null;
        }
        pruneAttempts(t);
        if (state) {
            // Keep one attempt per broadcast across early/late resumes and restarts.
            state.expiresAt = Math.max(state.expiresAt, t + ATTEMPT_TTL_MS);
            if (state.running) { state.rerun = id; return state.timer; }
            if (state.timer) return state.timer;
            if (state.posted || state.terminal) return null;
        }
        state = state || { expiresAt: t + ATTEMPT_TTL_MS, posted: false, terminal: false, running: false, timer: null, rerun: 0, token: 0, streamId: id };
        state.streamId = id;
        const token = ++state.token;
        const timer = setTimer(() => runAttempt(key, state, token), delayMs);
        state.timer = timer;
        attempts.set(key, state);
        if (timer && typeof timer.unref === 'function') timer.unref();
        return timer;
    }

    async function runAttempt(key, state, token) {
        if (state.token !== token) return null;
        state.timer = null;
        if (attempts.get(key) !== state) return null;
        const t = now();
        if (state.expiresAt <= t) {
            attempts.delete(key);
            return null;
        }
        state.running = true;
        let result;
        try { result = await post(state.streamId, key); }
        catch (e) {
            if (log && log.warn) log.warn(`[LiveGlobal] ${e.message}`);
            result = { posted: false, why: 'delivery failed' };
        }
        state.running = false;
        if (result.posted) {
            state.posted = true;
            state.rerun = 0;
            return result;
        }
        if (TERMINAL_WHY.has(result.why)) {
            state.terminal = true;
            state.rerun = 0;
            return result;
        }
        // Abandoned/unavailable attempt: keep the broadcast record until it expires, and re-arm if a
        // resumed part/restart arrived while this lookup was running.
        if (state.rerun) {
            const id = state.rerun;
            state.rerun = 0;
            state.streamId = id;
            const nextToken = ++state.token;
            const timer = setTimer(() => runAttempt(key, state, nextToken), delayMs);
            state.timer = timer;
            if (timer && typeof timer.unref === 'function') timer.unref();
        }
        return result;
    }

    return { post, schedule };
}

let _default = null;
/** The service's own instance: the database, Chat's delivery and the public address. */
function schedule(streamId, broadcastId = null) {
    if (!_default) {
        let base = 'https://openvibe.live';
        try { base = String(require('../config').baseUrl || base); } catch { /* the public address */ }
        _default = createLiveGlobal({ db: require('../db/database'), deliver: (b) => require('../chat/chat-delivery').message(b), base });
    }
    return _default.schedule(streamId, broadcastId);
}

module.exports = { createLiveGlobal, schedule, DELAY_MS, GLOBAL_GAP_MS, GLOBAL_PER_HOUR, ATTEMPT_TTL_MS };
