'use strict';
/**
 * "Right now" when nobody is live (the owner, 12-27: the home's first screen read "Right now 0 LIVE 0 WATCHING 100
 * CHATTED"). What there is instead of the zeros: the last stream that ended (who, its title, how long ago, and Watch,
 * which opens the channel), how many people chatted in the last day, and the next public scheduled stream.
 *
 *   read()        → { live, last, chatted, next } (raw, kept QUIET_TTL_MS; a read that failed is not kept)
 *   view(q, now)  → the same with the words chosen at this instant (kit.when, digest's until), for
 *                   public/js/home-hero-copy.js `now`, which the server's first paint and the browser's board draw with.
 *
 * `live` is the count of listed live streams, or null when it could not be read: only a counted 0 draws the quiet
 * panel. `chatted` is Chat's own answer, confirmed for this read, or null (never a zero filled in for a Chat that did not answer,
 * nor an older answer for one that did not answer now: that read is not kept, so the next one asks again). The last
 * stream follows the home's own rules: listed, not 18+ (the stream's flag, its channel's and its labels), not a test,
 * banned or deleted account, and a title the front page may show (else the name and the time alone).
 */
const db = require('../db/database');
const kit = require('openvibe-shared/kit');
const { frontPageOk } = require('./front-page-text');
const { until } = require('./digest');

const QUIET_TTL_MS = 15_000;
const CHAT_WAIT_MS = 800;
const DAY_MS = 86_400_000;
const FAILED = Symbol('failed');
let cache = { at: 0, data: null, loading: null };

const person = `COALESCE(u.is_banned, 0) = 0 AND COALESCE(u.is_test, 0) = 0 AND u.deleted_at IS NULL`;
const safe = (promise) => Promise.resolve(promise).catch(() => FAILED);
const title = (t) => {
    const s = String(t || '').replace(/\s+/g, ' ').trim();
    return s && s !== 'Untitled Stream' && frontPageOk(s) ? s.slice(0, 140) : null;
};
const within = (promise, ms) => {
    let timer;
    return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, FAILED); })]).finally(() => clearTimeout(timer));
};

async function load(now) {
    const [live, last, next, chat] = await Promise.all([
        safe(db.get(`SELECT COUNT(*) AS n FROM streams s WHERE s.is_live = 1 AND ${db.listedSql('s')}`)),
        safe(db.get(`SELECT s.title, s.ended_at, u.username, u.display_name FROM streams s JOIN users u ON u.id = s.user_id
            LEFT JOIN channels ch ON ch.user_id = s.user_id
            WHERE COALESCE(s.is_live, 0) = 0 AND s.ended_at IS NOT NULL AND ${person} AND ${db.listedSql('s')}
              AND COALESCE(s.is_nsfw, 0) = 0 AND COALESCE(ch.force_nsfw, 0) = 0
              AND NOT COALESCE((s.content_labels -> 'labels') @> '["18+"]'::jsonb, false)
            ORDER BY s.ended_at DESC LIMIT 1`)),
        safe(db.get(`SELECT a.title, a.starts_at, u.username, u.display_name FROM agent_stream_schedules a JOIN users u ON u.id = a.user_id
            WHERE a.state = 'scheduled' AND a.visibility = 'public' AND a.starts_at > ? AND ${person}
            ORDER BY a.starts_at LIMIT 1`, [new Date(now).toISOString()])),
        // Only a count Chat confirmed just now: an outage answers no number and is asked again, never Chat's older answer
        // kept here as fresh (confirmedWindowStats throws; the other readers keep their last good value).
        within(safe(require('../chat/chat-reads').confirmedWindowStats({ since: now - DAY_MS })), CHAT_WAIT_MS),
    ]);
    const n = live === FAILED || !live ? NaN : Number(live.n);
    const chatters = chat === FAILED || !chat ? null : chat.chatters;
    const data = {
        live: Number.isSafeInteger(n) && n >= 0 ? n : null,
        last: last && last !== FAILED && last.username ? { username: last.username, display_name: last.display_name || null, title: title(last.title), ended_at: last.ended_at } : null,
        chatted: Number.isSafeInteger(chatters) && chatters >= 0 ? chatters : null,
        next: next && next !== FAILED && next.username ? { username: next.username, display_name: next.display_name || null, title: title(next.title), starts_at: new Date(next.starts_at).toISOString() } : null,
    };
    return { data, complete: ![live, last, next, chat].includes(FAILED) };
}

/** The quiet panel's facts, shared by every home answer for QUIET_TTL_MS; one read at a time. */
function read(now = Date.now()) {
    if (cache.data && now - cache.at < QUIET_TTL_MS) return Promise.resolve(cache.data);
    if (!cache.loading) {
        cache.loading = load(now).then(({ data, complete }) => {
            // A read that failed in part answers this once and is asked again next time, never kept as "nothing".
            cache = complete ? { at: Date.now(), data, loading: null } : { at: 0, data: null, loading: null };
            return data;
        }).finally(() => { cache.loading = null; });
    }
    return cache.loading;
}

/** The facts with their words for this instant: { live, chatted, last: { …, when }, next: { …, when } }. */
function view(q, now = Date.now()) {
    if (!q) return null;
    const ended = q.last ? kit.when(q.last.ended_at, now) : null;
    return {
        live: q.live,
        chatted: q.chatted,
        last: q.last && ended.text ? { username: q.last.username, display_name: q.last.display_name, title: q.last.title, when: ended } : null,
        next: q.next && Date.parse(q.next.starts_at) > now ? { username: q.next.username, display_name: q.next.display_name, title: q.next.title, when: { iso: q.next.starts_at, text: until(q.next.starts_at) } } : null,
    };
}

/** read() then view(), never throwing: null when there is nothing to tell. */
async function current(now = Date.now()) {
    try { return view(await read(now), Date.now()); } catch { return null; }
}

function _reset() { cache = { at: 0, data: null, loading: null }; }

module.exports = { read, view, current, QUIET_TTL_MS, _reset };
