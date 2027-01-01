'use strict';
/**
 * Whether a person is live now: on OpenVibe.Live, and on the Twitch, Kick and YouTube accounts they linked to OpenVibe
 * themselves (platform_connections: their own sign-in there, the links server/profiles-elsewhere reads). For services
 * at GET /internal/live-now/:subject (capability live.live_now.read): OpenVibe.Chat covers private messages while
 * somebody streams anywhere.
 *
 *   { openvibe, twitch, kick, youtube, since, checked_at }
 *   openvibe    a live stream row of theirs, unlisted ones too (this answer is for covering them, never shown)
 *   twitch, kick, youtube   true or false as the site says; null when nothing is linked there or it cannot be told
 *               (no app keys, the site down, YouTube's day allowance kept for going live)
 *   since       when the earliest of the live ones started (ISO), null when live nowhere
 *
 * The sites are asked only about a person somebody asks about, at most once a minute per person (an answer is kept a
 * minute), with the official APIs and the app keys Live has: Twitch GET /helix/streams (app token, 100 ids a call) and
 * Kick GET /public/v1/channels (app token, 50 ids a call) take everyone asked about within BATCH_MS in one call.
 * YouTube has no app call for it short of a 100-unit search, so it is liveBroadcasts.list with the person's own link
 * (1 unit, counted with the go-live calls in platform-oauth.js).
 *
 * Pushed with LIVE_NOW_EVENTS=1 (off to begin with): everyone asked about in the last WATCH_MS is checked again once a
 * minute, and a change is one live.live_now.changed event on OpenVibe.Events through Live's outbox:
 * { subject, openvibe, elsewhere, changed_at }, no title, no address, no site named.
 */
const db = require('../db/database');
const oauth = () => require('../integrations/platform-oauth');

const TTL_MS = 60000;
const WATCH_MS = 15 * 60000;
const BATCH_MS = 50;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENT_TYPE = 'live.live_now.changed';

let clock = () => Date.now();
const kept = new Map();     // subject → { at, answer: Promise }
const watched = new Map();  // subject → when somebody last asked
const told = new Map();     // subject → { openvibe, elsewhere } last seen, with pushing on

// SQLite-era ov_now() text is UTC without a zone ('2026-09-23 01:30:00').
function iso(v) {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// App access tokens (client credentials with the app keys in site settings), kept until five minutes before they end.
const appTokens = new Map();
async function appToken(platform, url) {
    const t = appTokens.get(platform);
    if (t && clock() < t.until) return t;
    const cfg = await oauth().getClientConfig(platform);
    if (!cfg.configured) return null;
    const tok = await oauth().postForm(url, { client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'client_credentials' });
    if (!tok.access_token) return null;
    const out = { token: tok.access_token, clientId: cfg.clientId, until: clock() + Math.max(60, (Number(tok.expires_in) || 3600) - 300) * 1000 };
    appTokens.set(platform, out);
    return out;
}

/** One call for everyone asked about within BATCH_MS, at most `max` ids a call. ask(ids) → Map id → { live, since }. */
function batcher(platform, max, ask) {
    let waiting = new Map();
    let timer = null;
    const flush = async () => {
        const now = waiting;
        waiting = new Map();
        timer = null;
        const ids = [...now.keys()];
        const parts = [];
        for (let i = 0; i < ids.length; i += max) parts.push(ids.slice(i, i + max));
        await Promise.all(parts.map(async (part) => {
            let found = null;
            try { found = await ask(part); } catch (err) {
                if (err?.status === 401) appTokens.delete(platform);
                console.warn(`[LiveNow] ${platform} not asked: ${String(err?.message || err).slice(0, 200)}`);
            }
            for (const id of part) for (const resolve of now.get(id)) resolve(found?.get(id) || null);
        }));
    };
    return (id) => new Promise((resolve) => {
        if (!waiting.has(id)) waiting.set(id, []);
        waiting.get(id).push(resolve);
        if (!timer) timer = setTimeout(flush, BATCH_MS);
    });
}

// Twitch lists only the streams that are live: an id it leaves out is not live.
const twitch = batcher('twitch', 100, async (ids) => {
    const app = await appToken('twitch', 'https://id.twitch.tv/oauth2/token');
    if (!app) return null;
    const q = ids.map(id => `user_id=${encodeURIComponent(id)}`).join('&');
    const out = await oauth().getJson(`https://api.twitch.tv/helix/streams?${q}&first=100`, { Authorization: `Bearer ${app.token}`, 'Client-Id': app.clientId });
    const found = new Map(ids.map(id => [id, { live: false }]));
    for (const s of out.data || []) if (s.type === 'live') found.set(String(s.user_id), { live: true, since: s.started_at });
    return found;
});

// Kick answers each channel with its stream; a channel it leaves out cannot be told. Its array parameters are named
// with [] (broadcaster_user_id[]=…, as slug[]= in restream-manager.js); the bare name is not read as the list.
const kick = batcher('kick', 50, async (ids) => {
    const app = await appToken('kick', 'https://id.kick.com/oauth/token');
    if (!app) return null;
    const q = ids.map(id => `broadcaster_user_id[]=${encodeURIComponent(id)}`).join('&');
    const out = await oauth().getJson(`https://api.kick.com/public/v1/channels?${q}`, { Authorization: `Bearer ${app.token}` });
    const found = new Map();
    for (const c of out.data || []) {
        if (c.broadcaster_user_id == null) continue;
        const live = c.stream?.is_live === true;
        found.set(String(c.broadcaster_user_id), { live, since: live ? c.stream.start_time : null });
    }
    return found;
});

async function youtube(conn) {
    const P = oauth();
    if (P.ytQuotaPressure() >= P.YT_QUOTA_SOFT) return null;   // the rest of the day's allowance is for going live
    try {
        const token = await P.getValidAccessToken(conn);
        if (!token) return null;
        P.ytQuotaNote(1);
        const out = await P.getJson('https://youtube.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet&broadcastStatus=active&broadcastType=all&maxResults=1',
            { Authorization: `Bearer ${token}` });
        const b = (out.items || [])[0];
        return b ? { live: true, since: b.snippet?.actualStartTime || null } : { live: false };
    } catch (err) {
        console.warn(`[LiveNow] youtube not asked: ${String(err?.message || err).slice(0, 200)}`);
        return null;
    }
}

const ASK = {
    twitch: (c) => (c.platform_user_id ? twitch(String(c.platform_user_id)) : null),
    kick: (c) => (c.platform_user_id ? kick(String(c.platform_user_id)) : null),
    youtube,
};

/** What Live itself knows: { streams, links } (the live rows, the linked accounts), or null for nobody here. */
async function lookup(subject) {
    const user = await require('../auth/usernames').bySubject(subject);
    if (!user) return null;
    const links = (await db.getPlatformConnectionsByUserId(user.id) || []).filter(c => Object.hasOwn(ASK, c.platform));
    return { streams: await db.getLiveStreamsByUserId(user.id) || [], links };
}

// found: lookup(subject)'s answer. Every site question is put in the same turn, so people looked up together are batched.
async function check(found) {
    const answer = { openvibe: false, twitch: null, kick: null, youtube: null, since: null, checked_at: new Date(clock()).toISOString() };
    if (!found) return answer;
    const starts = [];
    for (const s of found.streams) { answer.openvibe = true; starts.push(iso(s.started_at)); }
    await Promise.all(found.links.map(async (c) => {
        const r = await ASK[c.platform](c);
        answer[c.platform] = r ? r.live : null;
        if (r?.live) starts.push(iso(r.since));
    }));
    const known = starts.filter(Boolean).sort();
    if (known.length) answer.since = known[0];
    return answer;
}

const keptNow = (subject) => { const k = kept.get(subject); return k && clock() - k.at < TTL_MS ? k : null; };

function fresh(subject, found) {
    const k = keptNow(subject);
    if (k) return k.answer;
    const answer = (found !== undefined ? Promise.resolve(found) : lookup(subject)).then(check).then(async (a) => {
        if (pushing()) await changed(subject, a).catch((err) => console.warn('[LiveNow] change not pushed:', err.message));
        return a;
    });
    kept.set(subject, { at: clock(), answer });
    answer.catch(() => { if (kept.get(subject)?.answer === answer) kept.delete(subject); });
    return answer;
}

/** The answer for one person (usr_…): asked of the sites at most once a minute. */
async function liveNow(subject) {
    if (!SUBJECT_RE.test(String(subject || ''))) throw Object.assign(new Error('subject is a Network user (usr_…)'), { status: 400 });
    if (pushing()) watched.set(subject, clock());   // only the minute's check (pushing on) reads and forgets it
    if (kept.size > 5000) for (const [s, k] of kept) if (clock() - k.at >= TTL_MS) kept.delete(s);
    return fresh(subject);
}

const pushing = () => ['1', 'on', 'true'].includes(String(process.env.LIVE_NOW_EVENTS || '').toLowerCase());

// One person's changes are told one after another, so two checks in flight never both tell the same change.
const telling = new Map();  // subject → the last tell in flight
function changed(subject, a) {
    const run = (telling.get(subject) || Promise.resolve()).then(() => tell(subject, a));
    const tail = run.catch(() => {});
    telling.set(subject, tail);
    tail.then(() => { if (telling.get(subject) === tail) telling.delete(subject); });
    return run;
}

// elsewhere: live on a linked site. A site that cannot be told keeps what was last seen rather than ending it.
// What was told moves on only once the change is in the outbox: a failed or unwired outbox leaves it for the next check.
async function tell(subject, a) {
    const before = told.get(subject);
    const at = Date.parse(a.checked_at);
    if (before && at < before.at) return;   // an older, slower check never goes over a newer one
    const sites = [a.twitch, a.kick, a.youtube];
    const elsewhere = sites.includes(true) ? true : (sites.includes(null) ? !!before?.elsewhere : false);
    const now = { openvibe: a.openvibe, elsewhere, at };
    if (!before || (before.openvibe === now.openvibe && before.elsewhere === now.elsewhere)) { told.set(subject, now); return; }
    const events = require('../events/stream-events');
    let queued = false;
    await db.getDb().tx(async () => {
        queued = !!(await events.enqueue({
            event_type: EVENT_TYPE, actor: { type: 'service', id: 'live' },
            subject: { type: 'user', id: subject }, visibility: 'internal', priority: 'important',
            payload: { subject, openvibe: now.openvibe, elsewhere: now.elsewhere, changed_at: a.checked_at },
        }));
    });
    if (!queued) throw new Error('the outbox is not wired');
    told.set(subject, now);
    events.kick();
}

/** Everyone asked about in the last WATCH_MS, checked again; the others are forgotten. */
async function watchOnce() {
    const due = [];
    for (const [s, at] of watched) {
        if (clock() - at >= WATCH_MS) { watched.delete(s); told.delete(s); kept.delete(s); } else due.push(s);
    }
    // Everyone looked up first, then every site asked in one turn: one Twitch and one Kick call for all of them.
    const found = await Promise.all(due.map(s => (keptNow(s) ? undefined : lookup(s).catch(() => false))));
    await Promise.all(due.map((s, i) => (found[i] === false ? null : fresh(s, found[i]).catch(() => null))));
    return due.length;
}

let stopWatch = null;
function init() {
    if (stopWatch || !pushing()) return false;
    stopWatch = require('../utils/jobs').every('live-now-watch', TTL_MS, watchOnce, { initialDelayMs: TTL_MS, jitterMs: 5000 });
    return true;
}

function _reset() { kept.clear(); watched.clear(); told.clear(); telling.clear(); appTokens.clear(); if (stopWatch) stopWatch(); stopWatch = null; }

module.exports = { liveNow, watchOnce, init, EVENT_TYPE, TTL_MS, WATCH_MS, _setClock: (fn) => { clock = fn; }, _reset };
