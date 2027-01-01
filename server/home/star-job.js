/**
 * star-job.js — "Star of OpenVibe" picked by the site's AI, rotating daily.
 *
 * Candidates are streamers who went live in the last CANDIDATE_DAYS days (not banned). Each one
 * gets real stats — sessions, hours, peak/avg viewers, chat lines in their streams, new followers,
 * Rundown takes, language, what they stream (AI overview) — and the shared LLM picks who gets
 * the red carpet today and writes a one-line reason. Recent stars are excluded so it rotates
 * instead of parking on one person. With AI off (or a bad answer) a plain score picks instead.
 *
 * State:  site_state `star_pick` = { username, reason, headline, picked_at, next_at, by, history[] }
 *         site_setting `star_streamer` = the current username (what /api/home/star reads)
 *         site_setting `star_streamer_pinned` = a manual override: set → the job leaves it alone.
 */
'use strict';
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const { categorySql } = require('../streaming/category');

const ROTATE_MS = 24 * 60 * 60 * 1000;      // a new star every day
const CHECK_MS = 30 * 60 * 1000;            // how often the job looks at the clock
const CANDIDATE_DAYS = 14;
const HISTORY_KEEP = 4;                     // last N stars are ineligible
const STATE_KEY = 'star_pick';

let _timer = null, _busy = false;

async function loadPick() {
    try { const s = await db.getState(STATE_KEY); const o = typeof s === 'string' ? JSON.parse(s) : s; if (o && typeof o === 'object') return o; } catch { /* */ }
    return null;
}
async function pinned() { try { return String(await db.getSetting('star_streamer_pinned') || '').trim(); } catch { return ''; } }

/** Everyone who streamed recently, with the numbers the picker looks at. Only listed streams count (listedSql), as on the home pulse. */
async function candidates() {
    const rows = await db.all(`
        SELECT u.id, u.username, u.display_name, u.bio,
               COUNT(s.id) AS sessions,
               ROUND(SUM(COALESCE(s.duration_seconds, CASE WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at) - julianday(s.started_at)) * 86400 ELSE 0 END)) / 3600.0, 1)::float8 AS hours,
               MAX(COALESCE(s.peak_viewers, 0)) AS peak_viewers,
               ROUND(AVG(COALESCE(s.peak_viewers, 0)), 1)::float8 AS avg_peak,
               MAX(s.started_at) AS last_live_at,
               STRING_AGG(s.id::text, ',') AS stream_ids,
               (SELECT COUNT(*) FROM follows f WHERE f.streamer_id = u.id AND f.created_at >= datetime('now', ?)) AS new_followers,
               (SELECT COUNT(*) FROM follows f WHERE f.streamer_id = u.id) AS followers,
               (SELECT COUNT(*) FROM rundown_segments r WHERE r.user_id = u.id AND r.status = 'live' AND r.said_at >= datetime('now', ?)) AS takes,
               (SELECT ${categorySql('ch')} FROM channels ch WHERE ch.user_id = u.id) AS category
        FROM users u JOIN streams s ON s.user_id = u.id
        WHERE s.started_at >= datetime('now', ?) AND ${db.listedSql('s')} AND COALESCE(u.is_banned, 0) = 0
        GROUP BY u.id
        ORDER BY hours DESC LIMIT 40`, [`-${CANDIDATE_DAYS} days`, `-${CANDIDATE_DAYS} days`, `-${CANDIDATE_DAYS} days`]) || [];
    // Chat lines in each candidate's listed streams of the window, from OpenVibe.Chat: summed stream by stream, so the
    // chat of an unlisted stream adds nothing (a channel-wide count did). One candidate's streams are read one after
    // another; the star pick is a daily background job, so the fan-out is cheap.
    await Promise.all(rows.map(async (r) => {
        const ids = String(r.stream_ids || '').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
        delete r.stream_ids;
        let lines = 0;
        for (const id of ids) {
            try { const s = await chatReads.streamStats(id); lines += Number(s && s.messages) || 0; } catch { /* that stream counts none */ }
        }
        r.chat_lines = lines;
    }));
    let i18n = null; try { i18n = require('../i18n/translate'); } catch { i18n = null; }
    for (const r of rows) {
        r.language = i18n ? (() => { try { return i18n.channelLanguage(r.id); } catch { return 'en'; } })() : 'en';
        r.score = Number(r.hours || 0) * 1.0 + Number(r.peak_viewers || 0) * 2 + Number(r.chat_lines || 0) / 40 + Number(r.new_followers || 0) * 3 + Number(r.takes || 0) * 1.5 + Math.min(Number(r.sessions || 0), 10) * 0.5;
    }
    return rows;
}

function scorePick(cands, exclude) {
    const ok = cands.filter(c => !exclude.has(c.username.toLowerCase()));
    const pool = ok.length ? ok : cands;
    return pool.slice().sort((a, b) => b.score - a.score)[0] || null;
}

async function aiPick(cands, exclude, previous) {
    let llm = null; try { llm = require('../ai/llm'); } catch { return null; }
    if (!llm || !llm.isEnabled() || !llm.withinBudget()) return null;
    const picked = cands.filter(c => !exclude.has(c.username.toLowerCase())).slice(0, 25);
    // What they stream is the overview the channel page shows (media-proxy/hidden-streams.js overviewShown): none while it
    // may tell of a stream that is hidden now, or when they hid it, since the headline and reason the AI writes are public.
    const hidden = require('../media-proxy/hidden-streams');
    const shown = await Promise.all(picked.map(c => hidden.overviewShown(c.id).then(o => o && (o.overview_short || o.overview), () => null)));
    const list = picked.map((c, i) => ({
        username: c.username, name: c.display_name || c.username, language: c.language, category: c.category || null,
        last_14d: { sessions: c.sessions, hours: c.hours, peak_viewers: c.peak_viewers, avg_peak_viewers: c.avg_peak, chat_lines: c.chat_lines, new_followers: c.new_followers, rundown_takes: c.takes },
        followers: c.followers, last_live: c.last_live_at,
        about: String(shown[i] || c.bio || '').replace(/\s+/g, ' ').slice(0, 220) || null,
    }));
    if (!list.length) return null;
    // The picking rules are OpenVibe.AI's versioned template live.home.star (WS-O task 2); Live sends the numbers.
    const out = await require('../ai/ai-service').structured('live.home.star', {
        recent_stars: Array.from(exclude).map(s => String(s).slice(0, 64)).slice(0, 40), previous_star: previous ? String(previous).slice(0, 64) : null, candidates: list,
    }, { meter: { kind: 'home_star', role: 'summary' } });
    if (!out) { console.warn('[Star] no answer from OpenVibe.AI — falling back to the score pick'); return null; }
    if (!out || !out.username) return null;
    const c = cands.find(x => x.username.toLowerCase() === String(out.username).toLowerCase());
    if (!c || exclude.has(c.username.toLowerCase())) return null;
    return { cand: c, headline: String(out.headline || '').trim().slice(0, 60), reason: String(out.reason || '').trim().slice(0, 170) };
}

/**
 * The current star's listed numbers over the last `days` days: { sessions, hours, peak_viewers }, sessions 0 when none
 * is listed; null when the read fails (the caller then keeps the star until the next check).
 */
async function listedEvidence(username, days) {
    try {
        const r = await db.get(`SELECT COUNT(s.id) AS sessions,
                   ROUND(SUM(COALESCE(s.duration_seconds, CASE WHEN s.ended_at IS NOT NULL THEN (julianday(s.ended_at) - julianday(s.started_at)) * 86400 ELSE 0 END)) / 3600.0, 1)::float8 AS hours,
                   MAX(COALESCE(s.peak_viewers, 0)) AS peak_viewers
            FROM users u JOIN streams s ON s.user_id = u.id
            WHERE LOWER(u.username) = LOWER(?) AND s.started_at >= datetime('now', ?) AND ${db.listedSql('s')}`,
        [String(username || ''), `-${days} days`]);
        return { sessions: Number((r && r.sessions) || 0), hours: Number((r && r.hours) || 0), peak_viewers: Number((r && r.peak_viewers) || 0) };
    } catch { return null; }
}

/**
 * Whether the stored pick's line is still backed by listed streams. A pick keeps the listed numbers it was written
 * from (`evidence`); within the star's day the window is a day longer, so its streams stay in it, and the listed
 * numbers can only grow, unless a counted stream has since become unlisted. A pick without them is from before only
 * listed streams counted, and its line may name the numbers of unlisted streams.
 */
function backed(cur, now) {
    const was = cur && cur.evidence;
    if (!was || !now) return false;
    return now.sessions >= Number(was.sessions || 0) && now.hours >= Number(was.hours || 0) && now.peak_viewers >= Number(was.peak_viewers || 0);
}

function plainLine(name, c) {
    return {
        headline: `${name} is today's star`,
        reason: `${c.hours || 0}h live across ${c.sessions} stream${c.sessions === 1 ? '' : 's'} in the last two weeks${c.peak_viewers ? `, peaking at ${c.peak_viewers} viewers` : ''}.`,
    };
}

/** Keeps the star and its day, with a line written from their listed numbers only. */
async function refresh(cur) {
    const ev = await listedEvidence(cur.username, CANDIDATE_DAYS);
    if (!ev) return { current: cur.username, next_at: cur.next_at };
    let name = cur.username;
    try { const u = await db.getUserByUsername(cur.username); if (u && u.display_name) name = u.display_name; } catch { /* */ }
    const line = ev.sessions ? plainLine(name, ev) : { headline: null, reason: null };
    await db.setState(STATE_KEY, JSON.stringify({ ...cur, ...line, by: 'score', evidence: ev }));
    return { current: cur.username, next_at: cur.next_at, refreshed: true };
}

/** Pick a new star now (force) or when the current one has had its day. */
async function rotate({ force = false } = {}) {
    if (_busy) return { busy: true };
    // Busy from the first read: a refresh of the line and a forced pick never write over each other.
    _busy = true;
    try {
        if (await pinned()) return { pinned: await pinned() };
        const cur = await loadPick();
        const now = Date.now();
        if (!force && cur && cur.next_at && now < Number(cur.next_at)) {
            const ev = await listedEvidence(cur.username, CANDIDATE_DAYS + 1);
            if (!ev || backed(cur, ev)) return { current: cur.username, next_at: cur.next_at };
            // The line counts streams that are no longer listed: it goes now, so it stays gone if the read that rewrites it fails.
            if (cur.headline || cur.reason) await db.setState(STATE_KEY, JSON.stringify({ ...cur, headline: null, reason: null }));
            // Still listed: same star, a line from listed numbers.
            if (ev.sessions) return await refresh({ ...cur, headline: null, reason: null });
        }
        const cands = await candidates();
        if (!cands.length) {
            // Nobody to replace a star whose streams are no longer listed: its reason line names their numbers, so it goes.
            const ev = cur && (cur.reason || cur.headline) ? await listedEvidence(cur.username, CANDIDATE_DAYS + 1) : null;
            if (ev && !ev.sessions) await db.setState(STATE_KEY, JSON.stringify({ ...cur, headline: null, reason: null }));
            return { none: true };
        }
        // Recent stars (and whatever the setting / env currently holds) are ineligible.
        const history = Array.isArray(cur && cur.history) ? cur.history.slice() : [];
        let currentName = ''; try { currentName = String(await db.getSetting('star_streamer') || require('../config').starStreamer || '').trim(); } catch { /* */ }
        if (currentName && !history.includes(currentName)) history.push(currentName);
        const exclude = new Set(history.slice(-HISTORY_KEEP).map(s => String(s).toLowerCase()));
        let by = 'ai';
        let pick = await aiPick(cands, exclude, currentName || null);
        if (!pick) {
            const c = scorePick(cands, exclude);
            if (!c) return { none: true };
            by = 'score';
            pick = { cand: c, ...plainLine(c.display_name || c.username, c) };
        }
        const nextHistory = history.filter(h => h.toLowerCase() !== pick.cand.username.toLowerCase()).concat(pick.cand.username).slice(-12);
        const evidence = { sessions: Number(pick.cand.sessions || 0), hours: Number(pick.cand.hours || 0), peak_viewers: Number(pick.cand.peak_viewers || 0) };
        const state = { username: pick.cand.username, headline: pick.headline, reason: pick.reason, picked_at: now, next_at: now + ROTATE_MS, by, history: nextHistory, evidence };
        await db.setState(STATE_KEY, JSON.stringify(state));
        await db.setSetting('star_streamer', pick.cand.username);
        console.log(`[Star] ${pick.cand.username} is the Star of OpenVibe for the next 24h (${by})${pick.headline ? ` — ${pick.headline}` : ''}`);
        return { picked: pick.cand.username, by };
    } catch (e) {
        console.warn('[Star] rotate failed:', e.message);
        return { error: e.message };
    } finally { _busy = false; }
}

function start() {
    if (_timer) return;
    setTimeout(() => { rotate().catch(() => {}); }, 60 * 1000);
    _timer = setInterval(() => { rotate().catch(() => {}); }, CHECK_MS);
    if (_timer.unref) _timer.unref();
    console.log('[Star] star-of-OpenVibe picker started (rotates daily, AI-picked)');
}

/** The headline and reason the home may show: none for a pick from before only listed streams counted, until the job rewrites it. */
function shownLine(p) {
    if (!p || !p.evidence) return { headline: null, reason: null };
    return { headline: p.headline || null, reason: p.reason || null };
}

module.exports = { start, rotate, loadPick, candidates, shownLine, ROTATE_MS, STATE_KEY, _aiPick: aiPick };
