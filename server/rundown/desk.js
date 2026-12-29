'use strict';
/**
 * The Rundown's desk (docs/rundown.md): what streamers talk about, written up.
 *
 * Every TICK_MS it reads streams' speech-to-text (stream_timeline_events, kind 'speech') a stretch at a time and asks
 * OpenVibe.AI (`live.rundown.segment`) what the streamer talked about in it. Each answer becomes segments
 * (rundown_segments): a topic, a headline, what they said, their take, the desk's quip and up to two of their own lines.
 * A finished stream becomes an episode (`live.rundown.episode`: title, logline, recap, chapters); a topic that gathers
 * takes gets its page rewritten (`live.rundown.topic`).
 *
 *   A live stream is read once its unread talk holds READ_WORDS words or spans READ_SPAN_SEC seconds; an ended one,
 *   whatever is left (TAIL_WORDS or more), then its episode. Streams that ended within BACKFILL_DAYS are read too, newest
 *   first, so the page has the last week the day it ships.
 *   At most CALLS_PER_TICK AI calls a tick and CALLS_PER_HOUR an hour, only while AI is on and within budget.
 *
 * What is kept (server/rundown/filters.js): a game's announcer lines never reach the AI; a quote survives only when it
 * is in the transcript word for word; a headline, account or take that uses an accusing word the transcript never used
 * drops the segment (a quip, only the quip). Streamers in arena_opt_outs (the Arena's
 * opt-out, kept for the Rundown) are never read. A streamer named in a segment is named by their whole username or
 * display name in the segment's own lines (server/rundown/names.js, wholeOnly), never a sound-alike.
 */
const db = require('../db/database');
const filters = require('./filters');
const titleSources = require('../streaming/auto-title-sources');
// A take everyone may see (server/rundown/read.js): the only kind a topic page is written from, and the pages' own rule.
const { TAKE_SHOWN, KEPT } = require('./read');

const TICK_MS = 5 * 60 * 1000;
const READ_WORDS = 700;
const READ_SPAN_SEC = 10 * 60;
const MIN_WORDS = 150;
const TAIL_WORDS = 120;
const MAX_WORDS = 2400;
const MAX_LINES = 380;          // the workflow takes at most 400 lines (Greek and other short-line speech hit it first)
const MAX_FAILS = 3;            // a stretch the AI refused this often is skipped, not retried every tick
const BACKFILL_DAYS = 7;
const CALLS_PER_TICK = 4;
const CALLS_PER_HOUR = 40;
const KNOWN_TOPICS = 20;         // the 20 most relevant titles per segment call (12-17: 50 cost too many input tokens)
const TOPIC_REFRESH_MS = 2 * 60 * 60 * 1000;   // topic pages rewrite at most every 2 h (12-17)
const TOPIC_REFRESH_TAKES = 2;                  // ...and only with 2 or more new takes
const MIN_SCORE = 3;            // a 1-2 is filler ("heading out for coffee", a garbled stretch): not kept
const PER_STREAM_TOPIC = 2;     // a stream keeps its best 2 takes on one topic (and 2 with no topic): more is play-by-play
const ANNOUNCE_PER_HOUR = 3;
const ANNOUNCE_WITHIN_H = 6;
const ANNOUNCE_LATE_H = 24;   // made public after it was written (opened, below): news for a day

let _calls = [];
let _fails = new Map();          // stream id → { at: read_to_sec, n }
let _repeated = { at: 0, set: new Set() };
let _langs = new Map();          // user id → { at, set } of the languages they speak
const OWN_LANGUAGE_SHARE = 0.1;  // a language is theirs at 10% of their lines or more
let _announced = [];
let _unanswered = new Map();     // batch key → asks in a row whose answer was lost (startBatch)
let _busy = false;
let _job = null;

const words = (t) => String(t || '').split(/\s+/).filter(Boolean).length;
const parseJson = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const toMs = (t) => { const ms = Date.parse(String(t || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(t || '')) ? '' : 'Z')); return Number.isFinite(ms) ? ms : null; };
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const daysAgo = (n) => sqlTime(Date.now() - n * 86400000);

async function enabled() {
    try { const v = await db.getSetting('rundown_enabled'); return v === null || v === undefined || v === true || v === 'true' || v === 1 || v === '1'; } catch { return true; }
}
async function aiOn() {
    try { const llm = require('../ai/llm'); return await llm.isEnabled() && await llm.bulkWithinBudget(); } catch { return false; }
}
function budgetLeft() {
    const now = Date.now();
    _calls = _calls.filter((t) => now - t < 3600_000);
    return _calls.length < CALLS_PER_HOUR;
}
const AI_WAIT_MS = 200_000;
const meterFor = (workflow, userId) => ({ kind: workflow.replace(/^live\./, '').replace(/\./g, '_'), role: 'chat', ownerUserId: userId, source: 'rundown' });
async function ai(workflow, input, userId, { guard = null } = {}) {
    _calls.push(Date.now());
    // Background writing: AI gives these 180 s (its background timeout), so the desk waits that long and a little more
    // for the queue. At 60 s a quarter of the answers came after the desk had stopped waiting (2026-11-15).
    // guard: asked again right before the run POST and before its one 401 retry (ai-service); false sends nothing.
    return await require('../ai/ai-service').structured(workflow, input, { pollMs: AI_WAIT_MS, meter: meterFor(workflow, userId), guard: guard || undefined });
}
const clean = (t, n) => {
    const s = String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    return s.slice(0, n) || null;
};

// ── Who can be named ─────────────────────────────────────────
let _people = { at: 0, entries: [] };
/**
 * Name entries for every streamer who streamed in the last 60 days. Only a whole name counts (server/rundown/names.js),
 * and never a name that is an everyday word or shorter than 5 letters: "you rubes" names nobody.
 */
async function nameEntries() {
    if (Date.now() - _people.at < 10 * 60 * 1000) return _people.entries;
    const rows = await db.all('SELECT u.id, u.username, u.display_name FROM users u WHERE u.id IN (SELECT DISTINCT user_id FROM streams WHERE started_at >= ?)', [daysAgo(60)]);
    const names = require('./names');
    const roster = { order: rows.map((r) => r.id), byId: Object.fromEntries(rows.map((r) => [r.id, { user: r }])) };
    const entries = names.rosterEntries(roster).filter((e) => e.whole && String(e.name).replace(/[^a-z0-9]/gi, '').length >= 5 && !names.COMMON.has(String(e.name).toLowerCase()));
    _people = { at: Date.now(), entries };
    return _people.entries;
}
async function mentionsIn(text, speakerId) {
    const found = require('./names').findMentions(text, await nameEntries(), { excludeUserId: speakerId, wholeOnly: true });
    return [...new Set(found.map((m) => Number(m.userId)).filter(Boolean))];
}

// ── Topics ───────────────────────────────────────────────────
/** The 20 most relevant known topics for a segment call: this streamer's recent topics first, then the newest. */
async function knownTopics(userId = null) {
    const since = daysAgo(30);
    const out = [];
    const seen = new Set();
    const add = (rows) => {
        for (const r of rows) {
            const title = String(r.title || '').trim();
            if (!title || seen.has(title) || filters.vagueTopic(title)) continue;
            seen.add(title); out.push(title);
            if (out.length >= KNOWN_TOPICS) return;
        }
    };
    if (userId != null) {
        const mine = await db.all(`SELECT t.title, MAX(s.said_at) AS used_at
            FROM rundown_segments s JOIN rundown_topics t ON t.id = s.topic_id
            WHERE s.user_id = ? AND s.status = 'live' AND t.status = 'live' AND t.last_seen_at >= ?
            GROUP BY t.id, t.title ORDER BY used_at DESC LIMIT ?`, [Number(userId), since, KNOWN_TOPICS]);
        add(mine);
    }
    if (out.length < KNOWN_TOPICS) {
        const recent = await db.all("SELECT title FROM rundown_topics WHERE status = 'live' AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT ?",
            [since, KNOWN_TOPICS * 2]);
        add(recent);
    }
    return out.slice(0, KNOWN_TOPICS);
}
/** The topic for a name: the same slug, else a recent topic with most of the same key words, else a new one. */
async function topicFor(title, kind, at) {
    const slug = filters.slugify(title);
    if (!slug || filters.vagueTopic(title)) return null;   // a segment with no real subject keeps no topic
    let row = await db.get('SELECT id, title FROM rundown_topics WHERE slug = ?', [slug]);
    if (!row) {
        const recent = await db.all('SELECT id, title FROM rundown_topics WHERE last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 300', [daysAgo(60)]);
        row = recent.find((t) => filters.sameTopic(t.title, title)) || null;
    }
    if (!row) {
        row = await db.get(`INSERT INTO rundown_topics (slug, title, kind, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (slug) DO UPDATE SET last_seen_at = rundown_topics.last_seen_at RETURNING id, title`, [slug, String(title).slice(0, 120), kind || 'other', at, at]);
    }
    return row;
}
/**
 * The episode's own setting (design 2026-11-06): the write-up registers itself with the streamer's default audience
 * the first time the desk writes it up, and the Share sheet changes it afterwards. A write-up the streamer deleted is
 * never written again unless they ask for it ("Write this stream up again").
 */
async function ensureShare(streamId, userId) {
    let subject = null;
    try { subject = await require('../auth/identity-sync').subjectOf(userId); } catch { subject = null; }
    if (!subject) return false;
    const audience = await require('./settings').defaultAudience(userId);
    return await require('./sharing').register(streamId, subject, audience);
}

async function recountTopic(topicId) {
    await db.run(`UPDATE rundown_topics SET
        takes = (SELECT COUNT(*) FROM rundown_segments WHERE topic_id = ? AND status = 'live'),
        streamers = (SELECT COUNT(DISTINCT user_id) FROM rundown_segments WHERE topic_id = ? AND status = 'live'),
        last_seen_at = COALESCE((SELECT MAX(said_at) FROM rundown_segments WHERE topic_id = ? AND status = 'live'), last_seen_at)
        WHERE id = ?`, [topicId, topicId, topicId, topicId]);
}

// ── Reading a stream ─────────────────────────────────────────
/**
 * A VOD was deleted (server/media-proxy/purge.js afterDelete, on every delete path): what the Rundown made from it goes.
 * Its segments and their reactions; the episode of each stream those segments came from (an episode is written from
 * them), with its reactions; each topic they were filed under is recounted, and its page, written from takes that are
 * gone, is cleared so the desk writes it again from what is left (two takes or more) or leaves it empty. The stream's
 * progress stays, so the desk does not read the deleted recording again. A day summary written from those takes goes
 * too (today.js forgetTakes). → { segments, episodes, topics }
 */
async function forgetVod(vodId) {
    const id = Number(vodId);
    const none = { segments: 0, episodes: 0, topics: 0 };
    if (!Number.isSafeInteger(id) || id <= 0) return none;
    const segs = await db.all('SELECT id, stream_id, topic_id, said_at FROM rundown_segments WHERE vod_id = ?', [id]);
    const segIds = segs.map((s) => Number(s.id));
    const streams = [...new Set(segs.map((s) => Number(s.stream_id)))];
    const episodes = (await db.all('SELECT stream_id FROM rundown_episodes WHERE vod_id = ? OR stream_id = ANY(?)', [id, streams])).map((e) => Number(e.stream_id));
    if (!segIds.length && !episodes.length) return none;
    // Their days owe a clean-up of their summaries before the rows go (today.js markWithdrawn), kept until it is done.
    if (segs.length) await require('./today').markWithdrawn(segs);
    if (segIds.length) {
        await db.run("DELETE FROM rundown_reactions WHERE item_type = 'segment' AND item_id = ANY(?)", [segIds]);
        await db.run('DELETE FROM rundown_segments WHERE id = ANY(?)', [segIds]);
    }
    if (episodes.length) {
        await db.run("DELETE FROM rundown_reactions WHERE item_type = 'episode' AND item_id = ANY(?)", [episodes]);
        await db.run('DELETE FROM rundown_episodes WHERE stream_id = ANY(?)', [episodes]);
    }
    const topics = [...new Set(segs.map((s) => s.topic_id).filter((t) => t != null).map(Number))];
    // A topic page rewrite kept for later (the batch class) holds the deleted takes' words: cancelled, never applied.
    await require('./delete').cancelTopicJobs(topics);
    // ...and so does an episode kept for later from them; like the episode deleted above, it is not written again.
    const held = await require('./delete').cancelEpisodeJobs(streams);
    if (held.length) await db.run('UPDATE rundown_progress SET done = 1, updated_at = ov_now() WHERE stream_id = ANY(?)', [held]);
    for (const topicId of topics) {
        await recountTopic(topicId);
        await db.run('UPDATE rundown_topics SET headline = NULL, summary = NULL, summary_takes = 0, summary_at = NULL WHERE id = ?', [topicId]);
        // With its record of the takes it was written from, so the takes left are uncovered and the topic is due.
        await db.run('DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?', [topicId]);
    }
    // A clean-up that fails leaves its marks for the next check (today.js retryPending); the write-up itself is gone.
    try { await require('./today').forgetTakes(segs); }
    catch (err) { console.warn(`[Rundown] the day summaries of deleted VOD ${id} are cleared at the next check:`, err.message); }
    // The Rundown pages rendered for anonymous readers go too: none keeps the deleted recording's words.
    require('./read').forgetRenderedPages();
    return { segments: segIds.length, episodes: episodes.length, topics: topics.length };
}

async function optedOut(userId) { try { return !!await db.get('SELECT 1 FROM arena_opt_outs WHERE user_id = ?', [userId]); } catch { return false; } }

/** Streams with unread speech or a missing episode: live ones first, then the newest ended ones. */
async function candidates() {
    return await db.all(`SELECT s.id, s.user_id, s.title, s.category, s.is_live, s.started_at, s.ended_at, s.peak_viewers, s.duration_seconds,
            COALESCE(p.read_to_sec, -1) AS read_to_sec
        FROM streams s LEFT JOIN rundown_progress p ON p.stream_id = s.id
        WHERE COALESCE(p.done, 0) = 0 AND (s.is_live = 1 OR s.ended_at >= ? OR s.started_at >= ?) AND ${db.listedSql('s')}
          AND s.id NOT IN (SELECT stream_id FROM rundown_deleted)
          AND NOT EXISTS (SELECT 1 FROM rundown_ai_jobs j WHERE j.kind = 'episode' AND j.item_id = s.id AND j.status IN ('pending', 'fallback', 'cancelled'))
          AND EXISTS (SELECT 1 FROM stream_timeline_events e WHERE e.stream_id = s.id AND e.kind = 'speech')
        ORDER BY s.is_live DESC, COALESCE(s.ended_at, s.started_at) DESC
        LIMIT 60`, [daysAgo(BACKFILL_DAYS), daysAgo(BACKFILL_DAYS)]);
}
async function setProgress(streamId, readTo, done = 0) {
    await db.run(`INSERT INTO rundown_progress (stream_id, read_to_sec, done, updated_at) VALUES (?, ?, ?, ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET read_to_sec = GREATEST(rundown_progress.read_to_sec, excluded.read_to_sec), done = excluded.done, updated_at = ov_now()`, [streamId, readTo, done]);
}

/**
 * Lines heard word for word on 3+ different streams in 30 days: a game's voice lines ("Wanna see a trick?", "An ally has
 * been slain."), speech-to-text's hallucinations on silence ("Thanks for watching, and I'll see you in the next video.",
 * "ご視聴ありがとうございました") and stock filler. None is anyone's take, so none reaches the AI or can be quoted.
 */
async function repeatedLines() {
    if (Date.now() - _repeated.at < 3600_000) return _repeated.set;
    const rows = await db.all(`SELECT text FROM stream_timeline_events WHERE kind = 'speech' AND created_at >= ? AND length(text) >= 8
        GROUP BY text HAVING COUNT(DISTINCT stream_id) >= 3`, [daysAgo(30)]);
    _repeated = { at: Date.now(), set: new Set(rows.map((r) => filters.norm(r.text))) };
    return _repeated.set;
}

/**
 * The languages a streamer speaks: those in 10% or more of their lines over 30 days (their top one always). A line in
 * any other language is something playing on their stream (iZoR_One speaks Greek and English; a Portuguese clip in the
 * background was written up as their story, 2026-10-19). null when there are too few lines to tell.
 */
async function ownLanguages(userId) {
    const c = _langs.get(userId);
    if (c && Date.now() - c.at < 6 * 3600_000) return c.set;
    const rows = await db.all("SELECT text FROM stream_timeline_events WHERE user_id = ? AND kind = 'speech' AND created_at >= ? ORDER BY id DESC LIMIT 4000", [userId, daysAgo(30)]);
    const counts = new Map();
    let total = 0;
    for (const r of rows) { const l = filters.lineLang(r.text); if (l) { counts.set(l, (counts.get(l) || 0) + 1); total++; } }
    let set = null;
    if (total >= 50) {
        const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        set = new Set(ranked.filter(([, n], i) => i === 0 || n / total >= OWN_LANGUAGE_SHARE).map(([l]) => l));
    }
    _langs.set(userId, { at: Date.now(), set });
    return set;
}

/** The next stretch: speech lines after read_to_sec; game lines, repeated lines and lines in a language the streamer does not speak out; at most MAX_WORDS. */
/**
 * The stream's chat messages, as seconds into the stream, for filters.readAloud(): a message the streamer's TTS read out
 * is in the transcript too. Read from OpenVibe.Chat a page at a time (oldest first) and kept per stream; no Chat, no
 * filtering.
 */
let _chat = new Map();             // stream id → { afterId, heard, at }
const CHAT_PAGE = 500;
async function streamChat(stream) {
    const started = toMs(stream.started_at);
    if (!started) return [];
    const hit = _chat.get(stream.id) || { afterId: 0, heard: [], at: 0 };
    if (Date.now() - hit.at > 60_000) {
        try {
            const chat = require('../chat/chat-client');
            for (let page = 0; page < 6; page++) {
                // The first page names no after_id: Chat refuses after_id=0 (an id is positive), which left every stream unfiltered.
                const out = await chat.readMessages({ stream_id: stream.id, after_id: hit.afterId || undefined, limit: CHAT_PAGE });
                const rows = (out && out.messages) || [];
                for (const m of rows) {
                    hit.afterId = Math.max(hit.afterId, Number(m.id) || 0);
                    const at = toMs(m.timestamp);
                    if (at && (m.message_type || 'chat') === 'chat') hit.heard.push(...filters.chatHeard([{ at: (at - started) / 1000, text: m.message }]));
                }
                if (rows.length < CHAT_PAGE) break;
            }
            hit.at = Date.now();
        } catch { /* Chat unreachable: read without it */ }
        _chat.set(stream.id, hit);
        if (_chat.size > 64) _chat.delete(_chat.keys().next().value);
    }
    return hit.heard;
}

async function nextStretch(stream) {
    const rows = await db.all(`SELECT start_sec, text, vod_id FROM stream_timeline_events
        WHERE stream_id = ? AND kind = 'speech' AND start_sec > ? ORDER BY start_sec ASC LIMIT 800`, [stream.id, stream.read_to_sec]);
    const repeated = await repeatedLines();
    const heard = rows.length ? await streamChat(stream) : [];
    const langs = await ownLanguages(stream.user_id);
    const theirs = (text) => { if (!langs) return true; const l = filters.lineLang(text); return !l || langs.has(l); };
    const lines = [];
    let n = 0, lastSec = Number(stream.read_to_sec);
    for (const r of rows) {
        const text = String(r.text || '').replace(/\s+/g, ' ').trim();
        const w = words(text);
        if (text && !filters.gameLine(text) && !repeated.has(filters.norm(text)) && theirs(text) && !filters.readAloud(text, Number(r.start_sec), heard)) {
            if ((n + w > MAX_WORDS || lines.length >= MAX_LINES) && lines.length) break;
            lines.push({ t: Math.round(Number(r.start_sec) * 10) / 10, text: text.slice(0, 1000), vod_id: r.vod_id });
            n += w;
        }
        lastSec = Number(r.start_sec);   // read up to here (a game line or an empty one is read too)
    }
    return { lines, words: n, lastSec, unread: rows.length };
}

/** Is this stretch ready to read now? A live stream waits for enough talk; an ended one is read to the end. */
function ready(stream, stretch) {
    if (!stretch.lines.length) return false;
    if (!Number(stream.is_live)) return stretch.words >= TAIL_WORDS;
    const span = stretch.lines[stretch.lines.length - 1].t - stretch.lines[0].t;
    return stretch.words >= MAX_WORDS * 0.9 || stretch.words >= READ_WORDS || (span >= READ_SPAN_SEC && stretch.words >= MIN_WORDS);
}

/**
 * Store the AI's segments for one stretch. Returns the number kept. `others` are the times of the lines the AI decided
 * were not the streamer (a game character, a video, other people): a quote from one goes, and a segment whose lines are
 * mostly theirs goes too.
 */
async function keepSegments(stream, stretch, segments, user, others = []) {
    const notTheirs = new Set((others || []).map((t) => Math.round(Number(t) * 10)));
    const isOther = (l) => notTheirs.has(Math.round(Number(l.t) * 10));
    const own = stretch.lines.filter((l) => !isOther(l));
    const source = own.map((l) => l.text).join('\n');
    const startedMs = toMs(stream.started_at) || Date.now();
    let kept = 0;
    for (const s of segments || []) {
        const title = clean(s.title, 90), what = clean(s.what, 500), take = clean(s.take, 300);
        let quip = clean(s.quip, 220);
        if (!title || !what || !s.topic || (Number(s.score) || 1) < MIN_SCORE) continue;
        // An accusation the transcript never made is the desk's invention: the segment goes (its quip alone, the quip).
        if (filters.addsAccusation(`${title} ${what} ${take || ''}`, source)) continue;
        // A detail that places someone (a time zone, a school, an address…) drops the segment; in a quip, the quip.
        if (filters.privateDetail(`${s.topic} ${title} ${what} ${take || ''}`)) continue;
        if (quip && (filters.addsAccusation(quip, source) || filters.privateDetail(quip))) quip = null;
        const span = stretch.lines.filter((l) => l.t >= Number(s.start) - 1 && l.t <= Number(s.end) + 1);
        if (span.length && span.filter(isOther).length / span.length > 0.6) continue;
        const spanText = (span.length ? span.filter((l) => !isOther(l)) : own).map((l) => l.text).join('\n');
        const quotes = (s.quotes || []).map((q) => {
            const text = filters.verifiedQuote(q.text, source);
            if (!text || filters.privateDetail(text) || (q.en && filters.privateDetail(q.en))) return null;
            return { text, sec: Number(q.t) || Number(s.start) || 0, en: q.en ? clean(q.en, 400) : null };
        }).filter(Boolean).slice(0, 2);
        const at = sqlTime(startedMs + (Number(s.start) || 0) * 1000);
        const topic = await topicFor(clean(s.topic, 120), s.kind, at);
        // One League night came back as a take per stretch under one topic. Past PER_STREAM_TOPIC, a better take replaces
        // the stream's weakest on that topic, and anything else goes.
        const score = Math.min(5, Math.max(1, Number(s.score) || 1));
        const mine = await db.all(`SELECT id, score FROM rundown_segments WHERE stream_id = ? AND ${topic ? 'topic_id = ?' : 'topic_id IS NULL'} ORDER BY score, id`,
            topic ? [stream.id, topic.id] : [stream.id]);
        if (mine.length >= PER_STREAM_TOPIC) {
            if (score <= Number(mine[0].score)) continue;
            await db.run("DELETE FROM rundown_reactions WHERE item_type = 'segment' AND item_id = ?", [mine[0].id]);
            await db.run('DELETE FROM rundown_segments WHERE id = ?', [mine[0].id]);
        }
        const vod = (span.find((l) => l.vod_id) || stretch.lines.find((l) => l.vod_id) || {}).vod_id || null;
        const useTitleSource = Boolean(topic && Number(stream.is_live) === 1 && titleSources.enabled());
        // A streamer who keeps themself out by the time the row is written (the opt-out ran during the AI call, or between
        // two of these inserts): the row is stored 'out', as setOptOut would have marked it, never 'live'. A stream
        // whose episode staff hid: 'hidden', as read.hide marked its other takes.
        const stored = await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, quip, score, quotes_json, mentions, vod_id, said_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM arena_opt_outs WHERE user_id = ?) THEN 'out'
                WHEN EXISTS (SELECT 1 FROM rundown_episodes WHERE stream_id = ? AND status = 'hidden') THEN 'hidden' ELSE 'live' END)${useTitleSource ? ' RETURNING id' : ''}`,
        [stream.id, user.id, topic ? topic.id : null, Number(s.start) || 0, Number(s.end) || Number(s.start) || 0, title, what, take, quip,
            score, JSON.stringify(quotes), await mentionsIn(spanText, user.id), vod, at, user.id, stream.id]);
        if (topic) await recountTopic(topic.id);
        await ensureShare(stream.id, user.id);
        if (useTitleSource && stored?.changes) {
            titleSources.rundown(db.getDb(), { streamId: stream.id, rowId: stored.lastInsertRowid });
        }
        kept++;
    }
    return kept;
}

async function readStretch(stream, user) {
    const stretch = await nextStretch(stream);
    if (!stretch.unread) return { called: false };
    if (!ready(stream, stretch)) {
        // An ended stream's last few words, or nothing but game lines: nothing to read; move past them.
        if (!Number(stream.is_live) || (!stretch.lines.length && stretch.unread)) await setProgress(stream.id, stretch.lastSec);
        return { called: false };
    }
    const earlier = (await db.all('SELECT title FROM rundown_segments WHERE stream_id = ? ORDER BY start_sec DESC LIMIT 6', [stream.id])).map((r) => r.title).reverse().join('; ');
    const out = await ai('live.rundown.segment', {
        streamer: user.display_name || user.username, title: String(stream.title || '').slice(0, 200), category: String(stream.category || '').slice(0, 80),
        topics: await knownTopics(stream.user_id), earlier: earlier.slice(0, 800), lines: stretch.lines.map(({ t, text }) => ({ t, text })),
    }, user.id);
    if (!out || !Array.isArray(out.segments)) {
        // Refused or failed: try again next tick, but a stretch that keeps failing is skipped rather than retried forever.
        const f = _fails.get(stream.id);
        const n = f && f.at === stream.read_to_sec ? f.n + 1 : 1;
        _fails.set(stream.id, { at: stream.read_to_sec, n });
        if (n >= MAX_FAILS) { _fails.delete(stream.id); await setProgress(stream.id, stretch.lastSec); console.warn(`[Rundown] stream ${stream.id}: skipped a stretch the AI refused ${n} times`); }
        return { called: true, failed: true };
    }
    _fails.delete(stream.id);
    // They kept themselves out while the AI wrote: nothing of the answer is kept, and the desk stops reading the stream
    // (as the tick does for a streamer already out).
    if (await optedOut(user.id)) { await setProgress(stream.id, stream.read_to_sec, 1); return { called: true, kept: 0 }; }
    const kept = await keepSegments(stream, stretch, out.segments, user, out.others);
    await setProgress(stream.id, stretch.lastSec);
    return { called: true, kept };
}

// ── Episodes ─────────────────────────────────────────────────
async function writeEpisode(stream, user) {
    const segs = await db.all("SELECT id, start_sec, title, what, take, quotes_json, vod_id, topic_id FROM rundown_segments WHERE stream_id = ? AND status = 'live' ORDER BY start_sec ASC LIMIT 40", [stream.id]);
    if (!segs.length) {
        // Read again (after a desk fix) and nothing was kept: the old write-up goes too (one staff took down stays down).
        await db.run("DELETE FROM rundown_reactions WHERE item_type = 'episode' AND item_id = ? AND EXISTS (SELECT 1 FROM rundown_episodes WHERE stream_id = ? AND status = 'live')", [stream.id, stream.id]);
        await db.run("DELETE FROM rundown_episodes WHERE stream_id = ? AND status = 'live'", [stream.id]);
        await db.run('DELETE FROM rundown_pictures WHERE stream_id = ?', [stream.id]);
        await setProgress(stream.id, stream.read_to_sec, 1);
        return { called: false };
    }
    const work = await episodeWork(stream, user, segs);
    if (batchOn('episode')) {
        const queued = await startBatch('episode', stream.id, work, user.id);
        if (queued) return queued;
    }
    // The ordinary call (the batch switch is off, or the batch class refused): a take taken down, an opt-out or a delete
    // while the batch POST awaited its refusal stops it, as for a topic page: the guard asks right before the POST.
    return await applyEpisode(stream.id, work.ctx, await ai('live.rundown.episode', work.input, user.id, { guard: () => episodeKept(stream.id, work.ctx) }));
}

/** What one episode write-up sends (input) and what its answer applies to (ctx: the takes, chapters' times, progress). */
async function episodeWork(stream, user, segs) {
    const topics = new Map((await db.all('SELECT id, title FROM rundown_topics WHERE id = ANY(?)', [[...new Set(segs.map((s) => s.topic_id).filter(Boolean))]])).map((t) => [t.id, t.title]));
    let chat = null;
    const minutes = Math.max(0, Math.round((Number(stream.duration_seconds) || ((toMs(stream.ended_at) || Date.now()) - (toMs(stream.started_at) || Date.now())) / 1000) / 60));
    const input = {
        streamer: user.display_name || user.username, title: String(stream.title || '').slice(0, 200), category: String(stream.category || '').slice(0, 80), minutes,
        peak_viewers: Number.isFinite(Number(stream.peak_viewers)) ? Number(stream.peak_viewers) : null, chat_messages: Number.isFinite(Number(chat)) ? Number(chat) : null,
        segments: segs.map((s) => ({ t: Math.round(Number(s.start_sec)), topic: topics.get(s.topic_id) || undefined, title: s.title, what: s.what, take: s.take || null, quotes: parseJson(s.quotes_json, []).map((q) => q.en || q.text).slice(0, 2) })),
    };
    const source = segs.map((s) => `${s.title} ${s.what} ${s.take || ''} ${parseJson(s.quotes_json, []).map((q) => q.text).join(' ')}`).join('\n');
    return { input, ctx: { sentIds: segs.map((s) => Number(s.id)), secs: segs.map((s) => Math.round(Number(s.start_sec))), topics: [...topics.values()], source,
        vod: (segs.find((s) => s.vod_id) || {}).vod_id || null, minutes, aired_at: stream.started_at || sqlTime(Date.now()), read_to_sec: stream.read_to_sec } };
}

/**
 * Apply one episode answer (null: no answer) to the takes it was asked from. The picture is queued and the chat
 * announcement sent here, from the answer's own words, so a write-up that waited in the batch class gets both when its
 * answer lands, never before: there is nothing to show or link until then. The announcement keeps its rule (once, within
 * ANNOUNCE_WITHIN_H of the stream's end); the batch deadline and its grace (3.5 h) fit inside it.
 */
async function applyEpisode(streamId, ctx, out) {
    const stream = await db.get('SELECT id, user_id, started_at, ended_at FROM streams WHERE id = ?', [streamId]);
    const user = stream && await db.get('SELECT id, username, display_name FROM users WHERE id = ?', [stream.user_id]);
    if (!user) return { called: true, failed: true };
    // They kept themselves out while the AI wrote: nothing is kept or announced, and the desk is done with the stream
    // (as readStretch and the tick do).
    if (await optedOut(user.id)) { await setProgress(stream.id, ctx.read_to_sec, 1); return { called: true, failed: true }; }
    // The write-up deleted, a take it was written from deleted or taken down since, or its slot unlisted since:
    // dropped. The stream stays unfinished unless deleted, so the desk writes it again from what is left (an unlisted
    // one once it is listed again).
    if (!await episodeKept(streamId, ctx)) return { called: true, failed: true };
    if (!out || !out.title || !out.recap) return { called: true, failed: true };
    const source = ctx.source;
    const recap = filters.addsAccusation(out.recap, source) || filters.privateDetail(out.recap) ? null : clean(out.recap.replace(/\n\s*\n/g, ' ¶ '), 1400);
    const title = clean(out.title, 80);
    if (!title || filters.addsAccusation(`${out.title} ${out.logline || ''}`, source) || filters.privateDetail(`${out.title} ${out.logline || ''}`)) { await setProgress(stream.id, ctx.read_to_sec, 1); return { called: true, failed: true }; }
    const chapters = (out.chapters || []).map((c) => ctx.sentIds[c.index] ? { sec: ctx.secs[c.index], title: clean(c.title, 60), segment_id: ctx.sentIds[c.index] } : null).filter((c) => c && c.title);
    const rewrite = !!await db.get('SELECT 1 FROM rundown_episodes WHERE stream_id = ?', [stream.id]);
    // The checks above and the write are one statement: a delete (its takes, the write-up, the account), a take taken
    // down, an opt-out or the slot going unlisted while the answer is applied leaves nothing behind, and nothing is pictured or announced.
    // An opt-out that lands after this insert marks the row 'out' (read.setOptOut), and only a row stored 'live' is
    // announced.
    const sent = ctx.sentIds.map(Number);
    const stored = await db.get(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
        SELECT ?::bigint, ?::bigint, ?::text, ?::text, ?::text, ?::text, ?::bigint, ?::integer, ?::text
        WHERE NOT EXISTS (SELECT 1 FROM rundown_deleted WHERE stream_id = ?::bigint)
          AND NOT EXISTS (SELECT 1 FROM arena_opt_outs WHERE user_id = ?::bigint)
          AND EXISTS (SELECT 1 FROM streams st WHERE st.id = ?::bigint AND ${db.listedSql('st')})
          AND (SELECT COUNT(*) FROM rundown_segments WHERE id = ANY(?::bigint[]) AND status = 'live') = ?::integer
        ON CONFLICT (stream_id) DO UPDATE SET title = excluded.title, logline = excluded.logline, recap = excluded.recap,
        chapters_json = excluded.chapters_json, vod_id = excluded.vod_id, minutes = excluded.minutes RETURNING status`,
    [stream.id, user.id, title, clean(out.logline, 220), recap ? recap.replace(/ ¶ /g, '\n\n') : null, JSON.stringify(chapters), ctx.vod, ctx.minutes, ctx.aired_at,
        stream.id, user.id, stream.id, sent, sent.length]);
    if (!stored) return { called: true, failed: true };
    await setProgress(stream.id, ctx.read_to_sec, 1);
    if (stored.status === 'out') return { called: true, failed: true };   // kept out: no picture, no notice
    await ensureShare(stream.id, user.id);
    // The episode's own picture: one pending row from these words; the job (pictures.js) makes it due-based.
    try { await require('./pictures').ensure(stream, user, { title, logline: out.logline, recap }, ctx.topics); }
    catch (e) { console.warn('[Rundown] picture not queued:', e.message); }
    if (!rewrite && stored && stored.status === 'live') await announce(stream, user, title).catch(() => {});   // written again (a re-read): announced once already
    return { called: true, episode: true };
}

/** A fresh episode (its stream ended within ANNOUNCE_WITHIN_H hours) goes to global chat, at most ANNOUNCE_PER_HOUR an hour. */
async function announce(stream, user, title, { withinH = ANNOUNCE_WITHIN_H } = {}) {
    const ended = toMs(stream.ended_at);
    if (!ended || Date.now() - ended > withinH * 3600_000) return false;
    // Global chat is read by everyone, so only an episode everyone may read is announced. Its recording decides first
    // (server/rundown/visibility.js), and what Live last heard about it is not enough: the owner may have made the
    // recording private a moment ago, with Media's event still on its way. So a recording is asked of Media itself,
    // fresh, every time; one Media does not say is Everyone (private, unknown, or Media unreachable) is not announced.
    // A stream recorded in parts is asked about every part its takes came from (the title is written from all of
    // them), and the strictest decides.
    if ((await require('./visibility').vodIdsFor(stream.id)).length) {
        let heard = null;
        try { heard = await require('./visibility').recheck(stream.id, { fresh: true }); } catch { heard = null; }
        if (!heard || heard.audience !== 'public') return false;
    }
    // Asked again at the last moment, not taken from the insert: an opt-out (or a staff hide) that finished while the
    // picture was set up leaves the episode 'out', and its title never goes to global chat. So does an episode that is
    // not Everyone: its own setting (the share row; before one is registered, the streamer's default audience, so a
    // fresh "Only me" episode is never announced) and its recording's. Nothing below waits before the message is
    // handed over.
    const still = await db.get(`SELECT 1 FROM rundown_episodes e WHERE e.stream_id = ? AND e.status = 'live'
        AND NOT EXISTS (SELECT 1 FROM arena_opt_outs o WHERE o.user_id = e.user_id)
        AND ${require('./visibility').OWN_AUDIENCE_SQL('e.stream_id', 'e.user_id')} = 'public'
        AND (e.vod_id IS NULL OR EXISTS (SELECT 1 FROM rundown_visibility rv WHERE rv.stream_id = e.stream_id))
        AND NOT EXISTS (SELECT 1 FROM rundown_visibility rv WHERE rv.stream_id = e.stream_id AND rv.vod_audience <> 'public')`, [stream.id]);
    if (!still) return false;
    const now = Date.now();
    _announced = _announced.filter((t) => now - t < 3600_000);
    if (_announced.length >= ANNOUNCE_PER_HOUR) return false;
    _announced.push(now);
    let base = 'https://openvibe.live';
    try { base = String(require('../config').baseUrl || base).replace(/\/$/, ''); } catch { /* */ }
    const url = `${base}/rundown/e/${stream.id}`;
    await require('../chat/chat-delivery').message({ username: 'THE RUNDOWN', user_id: null, message: `📰 ${user.display_name || user.username}: “${title}” at ${url}`.slice(0, 480), message_type: 'system', key: `rundown:episode:${stream.id}`, metadata: { rundown_episode: stream.id, url, picture_url: `${base}/api/rundown/e/${stream.id}/picture` }, is_global: true });
    return true;
}

/**
 * A stream's episode is everyone's now, and was not when it was written (its recording was made public: visibility.js, or
 * its own setting on the Share sheet: sharing.js). Its takes were recorded as passed over on their topics' pages
 * (saveTopicCoverage); they count as new ones now, so those pages are due as after any new take. The episode goes to
 * global chat as a fresh one does, once ever (the message's key), while its stream ended within a day.
 */
async function opened(streamId) {
    const id = Number(streamId);
    const freed = await db.run(`DELETE FROM rundown_topic_summary_takes c USING rundown_segments s
        WHERE c.take_id = s.id AND s.stream_id = ? AND s.status = 'live' AND NOT c.included`, [id]);
    const episode = await db.get("SELECT title FROM rundown_episodes WHERE stream_id = ? AND status = 'live'", [id]);
    const stream = episode && await db.get('SELECT * FROM streams WHERE id = ?', [id]);
    const user = stream && !Number(stream.is_live) && await db.get('SELECT id, username, display_name FROM users WHERE id = ?', [stream.user_id]);
    const announced = user ? await announce(stream, user, episode.title, { withinH: ANNOUNCE_LATE_H }) : false;
    return { takes: (freed && freed.changes) || 0, announced };
}

// ── Topic pages ──────────────────────────────────────────────
/** Record which takes the latest prompt covered (included) and which older ones were intentionally skipped by the
 * 30-take bound, using the snapshot taken before the AI call: takes that arrive during the call stay uncovered. */
async function saveTopicCoverage(topicId, sentIds, skippedIds = [], { keepPage = false } = {}) {
    // keepPage: no new page was written, so the one standing keeps the record of the takes it was written from (the
    // pages show it only while all of those are public, server/rundown/read.js PAGE_SHOWN).
    await db.run(`DELETE FROM rundown_topic_summary_takes WHERE topic_id = ?${keepPage ? ' AND NOT included' : ''}`, [topicId]);
    for (const id of sentIds) {
        await db.run('INSERT INTO rundown_topic_summary_takes (topic_id, take_id, included) VALUES (?, ?, true) ON CONFLICT (topic_id, take_id) DO UPDATE SET included = true', [topicId, Number(id)]);
    }
    for (const id of skippedIds) {
        await db.run(`INSERT INTO rundown_topic_summary_takes (topic_id, take_id, included) VALUES (?, ?, false) ON CONFLICT (topic_id, take_id) DO ${keepPage ? 'NOTHING' : 'UPDATE SET included = false'}`, [topicId, Number(id)]);
    }
    return sentIds.length;
}

/** What one topic page rewrite sends (input) and what its answer applies to (ctx), or null when there is nothing to send. */
async function topicWork(topicId) {
    const topic = await db.get('SELECT id, title, takes, summary_takes FROM rundown_topics WHERE id = ?', [topicId]);
    if (!topic) return null;
    // The workflow takes at most 30 takes: send the newest ones, not the oldest 30, so a busy topic's page is written
    // from what was just said (12-17). Keep them in time order for the model.
    // Only takes everyone may see (TAKE_SHOWN): the page is read by everyone, so it is never written from a take of a
    // non-public episode or recording, nor from a streamer who keeps themself out.
    const takes = await db.all(`SELECT s.id, s.what, s.take, s.quotes_json, s.said_at, u.username, u.display_name FROM rundown_segments s JOIN users u ON u.id = s.user_id
        WHERE s.topic_id = ? AND ${TAKE_SHOWN('s')} ORDER BY s.said_at DESC, s.id DESC LIMIT 30`, [topicId]);
    const sentIds = takes.map((t) => Number(t.id));
    const sentSet = new Set(sentIds);
    // Snapshot the live takes before the AI call, so takes arriving mid-call are not marked as handled/skipped. A live
    // take that is not public is skipped too (recorded, so the topic is not due again for it every pass).
    const liveIds = (await db.all("SELECT id FROM rundown_segments WHERE topic_id = ? AND status = 'live'", [topicId])).map((r) => Number(r.id));
    const skippedIds = liveIds.filter((id) => !sentSet.has(id));
    if (!takes.length) {
        // Nothing public left to write from: no page (one written from takes that are not public since goes), and
        // the topic is not due again until new takes come.
        if (liveIds.length) {
            await db.tx(async () => {
                await db.run('UPDATE rundown_topics SET headline = NULL, summary = NULL, summary_at = ov_now() WHERE id = ?', [topicId]);
                await saveTopicCoverage(topicId, [], skippedIds);
            });
        }
        return null;
    }
    takes.reverse();
    // The watermark advances only for the takes actually sent (30 of 35), never for older skipped backlog or mid-call takes.
    const input = { topic: topic.title, takes: takes.map((t) => ({ streamer: t.display_name || t.username, when: String(t.said_at).slice(0, 10), what: t.what, take: t.take || null, quote: (parseJson(t.quotes_json, [])[0] || {}).text || null })) };
    const source = takes.map((t) => `${t.what} ${t.take || ''} ${parseJson(t.quotes_json, []).map((q) => q.text).join(' ')}`).join('\n');
    return { input, ctx: { sentIds, skippedIds, watermark: sentIds.length, source } };
}

/**
 * Every take an answer was written from is still there and still shown to everyone. Deleted is deleted
 * (server/rundown/delete.js): a take deleted while its topic's rewrite was out (its streamer, its VOD, its stream or
 * account deleted) must not come back on the page, nor be sent to AI again. The same goes for a take staff hid
 * ('hidden'), whose streamer keeps themself out, or whose episode or recording is no longer Everyone: the row is still
 * there, but its words are not shown to everyone, so they are not written up or re-sent. Asked before applying an
 * answer, before a fallback, and (as the run's guard) right before each run POST and its retry. For a topic page; an
 * episode write-up asks episodeKept.
 */
async function takesKept(ctx) {
    const sent = ((ctx && ctx.sentIds) || []).map(Number);
    if (!sent.length) return false;
    const row = await db.get(`SELECT COUNT(*) AS n FROM rundown_segments s WHERE s.id = ANY(?) AND ${TAKE_SHOWN('s')}`, [sent]);
    return Number(row && row.n) === sent.length;
}

/**
 * Every take an episode write-up was written from is still live and kept (read.js KEPT: its streamer not keeping
 * themself out, its episode not hidden by staff), the write-up was not deleted, and its stream's slot is not unlisted
 * (migration 0078: no AI on an unlisted stream, even one that went unlisted while its write-up waited). An episode is its streamer's own
 * page, shown with its own audience, so unlike a topic page it is written from takes that are not Everyone too; a take
 * deleted, hidden or put away by an opt-out is not written up or sent to AI again. Asked before applying an answer,
 * before a fallback, and (as the run's guard) right before each run POST and its retry.
 */
async function episodeKept(streamId, ctx) {
    const sent = ((ctx && ctx.sentIds) || []).map(Number);
    if (!sent.length) return false;
    const row = await db.get(`SELECT COUNT(*) AS n FROM rundown_segments s WHERE s.id = ANY(?) AND s.stream_id = ? AND s.status = 'live' AND ${KEPT('s')}
        AND NOT EXISTS (SELECT 1 FROM rundown_deleted d WHERE d.stream_id = s.stream_id)
        AND EXISTS (SELECT 1 FROM streams st WHERE st.id = s.stream_id AND ${db.listedSql('st')})`, [sent, Number(streamId)]);
    return Number(row && row.n) === sent.length;
}

/** Apply one topic answer (null: no answer) to the snapshot it was asked from. */
async function applyTopic(topicId, ctx, out) {
    if (!await db.get('SELECT 1 FROM rundown_topics WHERE id = ?', [topicId])) return { called: true, failed: true };
    // Written from a take deleted since: dropped, the page untouched (the delete cleared it; it is due again from
    // what is left).
    if (!await takesKept(ctx)) return { called: true, failed: true };
    const usable = !!(out && out.summary) && !filters.addsAccusation(`${out.headline || ''} ${out.summary}`, ctx.source) && !filters.privateDetail(`${out.headline || ''} ${out.summary}`);
    const sent = ctx.sentIds.map(Number);
    // The text and the record of the takes it was written from (read.js PAGE_SHOWN) change together, in one
    // transaction, the topic row locked: a reader never gets the old text under the new takes (an old page written
    // from a take that is private since, shown because the new record names only public takes), and a hide or
    // opt-out (read.js recountTopicPages, which takes the same row) clears the page after this write, never before it.
    return await db.tx(async () => {
        if (!await db.get('SELECT id FROM rundown_topics WHERE id = ? FOR UPDATE', [topicId])) return { called: true, failed: true };
        // Older takes the 30-take bound skipped may be gone since: they are left out of the coverage.
        const ids = [...sent, ...ctx.skippedIds];
        const still = new Set((ids.length ? await db.all('SELECT id FROM rundown_segments WHERE id = ANY(?)', [ids]) : []).map((r) => Number(r.id)));
        const sentLeft = sent.filter((id) => still.has(id)), skippedLeft = ctx.skippedIds.filter((id) => still.has(id));
        if (!usable) {
            // No new page: the standing one keeps its own record. The takes of this pass are only marked handled
            // (included false, so the topic is not due again for them), never as what the standing page was written
            // from; a page with no record (written before 12-17) keeps none, so it stays shown only while every
            // take on the topic is public.
            if (!await takesKept(ctx)) return { called: true, failed: true };
            await saveTopicCoverage(topicId, [], [...sentLeft, ...skippedLeft], { keepPage: true });
            await db.run('UPDATE rundown_topics SET summary_takes = ?, summary_at = ov_now() WHERE id = ?', [ctx.watermark, topicId]);
            return { called: true, failed: true };
        }
        // Written only if every take is still shown at the write itself: a hide or opt-out that landed after the
        // check above is not undone by this write, and then nothing of this answer is kept.
        const wrote = await db.run(`UPDATE rundown_topics SET headline = ?, summary = ?, summary_takes = ?, summary_at = ov_now() WHERE id = ?
            AND (SELECT COUNT(*) FROM rundown_segments s WHERE s.id = ANY(?) AND ${TAKE_SHOWN('s')}) = ?`,
        [clean(out.headline, 100), clean(out.summary, 700), ctx.watermark, topicId, sent, sent.length]);
        if (!(wrote && wrote.changes)) return { called: true, failed: true };
        await saveTopicCoverage(topicId, sentLeft, skippedLeft);
        return { called: true };
    });
}

async function refreshTopic(topicId) {
    const work = await topicWork(topicId);
    if (!work) return { called: false };
    if (batchOn('topic')) {
        const queued = await startBatch('topic', topicId, work, null);
        if (queued) return queued;
    }
    // The ordinary background call: the batch switch is off, or the batch class refused (the one fallback). A take
    // hidden, kept out or made non-public while the batch POST awaited its refusal (or while this call's token was
    // fetched) stops it: the guard asks again right before the POST and before its retry.
    return await applyTopic(topicId, work.ctx, await ai('live.rundown.topic', work.input, null, { guard: () => takesKept(work.ctx) }));
}

// ── The batch class (RUNDOWN_TOPIC_BATCH=on, RUNDOWN_EPISODE_BATCH=on) ──
// A topic page or an episode write-up can wait: its run is queued in OpenVibe.AI's batch class (the provider's own
// batch API, at its batch price) and collected on a later tick. rundown_ai_jobs keeps the pending run id, the exact input and the snapshot the
// answer applies to, so a restart loses nothing. The answer is applied once (the row is claimed first). A batch that
// ends without an answer (or AI no longer knows it), or is still unanswered past its deadline and a grace, falls back
// once to the ordinary background call, with an idempotency key so a restart during the fallback replays the same run,
// never a second one; that run is metered after its claim, so a replay is metered once. Deleting a take, episode or
// VOD cancels the kept work of its topics (delete.js cancelTopicJobs: status 'cancelled', its input blanked): never
// applied, never sent again; the next pass asks AI to cancel the run and meters it only if it was charged anyway.
// A finished row keeps no input (only its attempt number, for the next key), and goes when its topic does.
// An episode row (kind 'episode', item_id the stream's id) works the same way; its stream is not a candidate while the
// row is open, its picture and announcement wait for the answer (applyEpisode), and a delete of its takes, episode, VOD
// or account cancels it (delete.js cancelEpisodeJobs): the desk then writes it again from what is left, if anything.
const BATCH_DEADLINE_H = 3;
const BATCH_GRACE_MS = 30 * 60 * 1000;
const BATCH_COLLECT = 50;
const OPEN = new Set(['queued', 'running', 'pending', 'waiting']);
const BATCH = {
    topic: { workflow: 'live.rundown.topic', env: 'RUNDOWN_TOPIC_BATCH', count: 'topics', apply: (id, ctx, out) => applyTopic(id, ctx, out), owner: async () => null,
        kept: (id, ctx) => takesKept(ctx) },
    episode: { workflow: 'live.rundown.episode', env: 'RUNDOWN_EPISODE_BATCH', count: 'episodes', apply: (id, ctx, out) => applyEpisode(id, ctx, out),
        owner: async (id) => ((await db.get('SELECT user_id FROM streams WHERE id = ?', [id])) || {}).user_id || null, kept: (id, ctx) => episodeKept(id, ctx) },
};
function batchOn(kind) { return /^(1|on|true|yes)$/i.test(String(process.env[BATCH[kind].env] || '').trim()); }
const jsonOf = (v) => (typeof v === 'string' ? parseJson(v, {}) : v || {});

/**
 * Queue one topic rewrite or episode in the batch class. → the caller's result, or null: the batch was refused (fall
 * back now). The run is attributed to whom the ordinary call would attribute it (the streamer, for an episode).
 * When AI's answer to the ask is lost (no answer, a timeout, a 5xx, an answer without a run), AI may have queued the
 * run anyway: no second run is started now. The next pass asks again under the same key, so AI hands back the run it
 * made; only after MAX_FAILS such asks in a row does the item fall back to the ordinary call.
 */
async function startBatch(kind, itemId, work, userId) {
    const { workflow, apply, kept } = BATCH[kind];
    const prior = await db.get('SELECT status, attempts FROM rundown_ai_jobs WHERE kind = ? AND item_id = ?', [kind, itemId]);
    if (prior && ['pending', 'fallback', 'cancelled'].includes(prior.status)) return { called: false, pending: true };
    const attempt = prior ? Number(prior.attempts) + 1 : 1;
    const hash = require('crypto').createHash('sha256').update(JSON.stringify(work.input)).digest('hex').slice(0, 16);
    const key = `rundown:${kind}:${itemId}:${hash}:${attempt}`;
    const aiService = require('../ai/ai-service');
    _calls.push(Date.now());
    const { run: r, problem } = await aiService.runOutcome(workflow, work.input, { waitMs: 0, idempotencyKey: `${key}:batch`, attribution: aiService.ownerRef(userId),
        options: { latency: 'batch', deadline_hours: BATCH_DEADLINE_H }, guard: () => kept(itemId, work.ctx) });
    if (!r) {
        // A take hidden, kept out or deleted, or for a topic page no longer Everyone (the guard said no, or it happened
        // while AI refused): nothing more is sent, by this pass or by the ordinary call.
        if (!await kept(itemId, work.ctx)) { _unanswered.delete(key); return { called: true, failed: true }; }
        const refused = !!problem && problem.status >= 400 && problem.status < 500;   // AI answered with a 4xx: nothing was made
        const lost = (_unanswered.get(key) || 0) + 1;
        if (refused || lost >= MAX_FAILS) { _unanswered.delete(key); return null; }
        _unanswered.set(key, lost);
        if (_unanswered.size > 256) _unanswered.delete(_unanswered.keys().next().value);
        return { called: true, failed: true };
    }
    _unanswered.delete(key);
    if (!OPEN.has(r.status)) {
        // Answered at once (a cached answer): apply it now. Ended without one: the ordinary call, once.
        const out = aiService.usable(r);
        if (!out) return null;
        await aiService.meter(r, meterFor(workflow, userId));
        return await apply(itemId, work.ctx, out);
    }
    const now = Date.now();
    await db.run(`INSERT INTO rundown_ai_jobs (kind, item_id, run_id, run_key, input, context, status, attempts, deadline_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, 'pending', ?, ?, ?, ?)
        ON CONFLICT (kind, item_id) DO UPDATE SET run_id = excluded.run_id, run_key = excluded.run_key, input = excluded.input, context = excluded.context,
            status = 'pending', attempts = excluded.attempts, deadline_at = excluded.deadline_at, created_at = excluded.created_at, updated_at = excluded.updated_at
        WHERE rundown_ai_jobs.status IN ('done', 'failed')`,
    [kind, itemId, String(r.id), key, JSON.stringify(work.input), JSON.stringify(work.ctx), attempt, now + BATCH_DEADLINE_H * 3600_000, now, now]);
    return { called: true, pending: true };
}

/** The one fallback: the ordinary background run under its own key, not metered here (metered after its claim). */
async function fallbackRun(kind, itemId, input, idempotencyKey, ctx) {
    _calls.push(Date.now());
    const aiService = require('../ai/ai-service');
    const { workflow, owner, kept } = BATCH[kind];
    return await aiService.run(workflow, input, { pollMs: AI_WAIT_MS, idempotencyKey, attribution: aiService.ownerRef(await owner(itemId)), guard: () => kept(itemId, ctx) });
}

/** Collect the open batch runs: apply each answer once, fall back once. → { topics, episodes, calls } (calls: fallbacks sent). */
async function collectBatches(maxCalls) {
    const done = { topics: 0, episodes: 0, calls: 0 };
    const aiService = require('../ai/ai-service');
    // A finished row whose topic or stream is gone has nothing left to key: it goes.
    await db.run(`DELETE FROM rundown_ai_jobs WHERE status IN ('done', 'failed')
        AND ((kind = 'topic' AND NOT EXISTS (SELECT 1 FROM rundown_topics t WHERE t.id = rundown_ai_jobs.item_id))
          OR (kind = 'episode' AND NOT EXISTS (SELECT 1 FROM streams s WHERE s.id = rundown_ai_jobs.item_id)))`);
    // An episode still waiting for a stream that is gone (an erased account), a streamer who opted out since, a
    // write-up deleted since, or a stream whose slot went unlisted since (migration 0078: no AI on it, told to nobody)
    // is cancelled like a deleted one: its words are blanked now and never sent again (no fallback), and AI is asked to
    // cancel the run below. An unlisted stream is not finished: listed again, it is a candidate and is written up anew.
    const unwanted = await db.all(`SELECT j.item_id FROM rundown_ai_jobs j LEFT JOIN streams s ON s.id = j.item_id
        WHERE j.kind = 'episode' AND j.status IN ('pending', 'fallback')
          AND (s.id IS NULL OR EXISTS (SELECT 1 FROM arena_opt_outs o WHERE o.user_id = s.user_id)
            OR EXISTS (SELECT 1 FROM rundown_deleted d WHERE d.stream_id = j.item_id) OR NOT ${db.listedSql('s')})`);
    if (unwanted.length) await require('./delete').cancelEpisodeJobs(unwanted.map((u) => u.item_id));
    const rows = await db.all("SELECT * FROM rundown_ai_jobs WHERE status IN ('pending', 'fallback', 'cancelled') ORDER BY created_at ASC LIMIT ?", [BATCH_COLLECT]);
    // A finished row keeps no input: the takes' words are not held past their answer.
    const claim = async (job, from, to) => !!await db.get(`UPDATE rundown_ai_jobs SET status = ?, updated_at = ?${['done', 'failed'].includes(to) ? ", input = '{}'::jsonb, context = '{}'::jsonb" : ''}
        WHERE kind = ? AND item_id = ? AND run_id = ? AND status = ? RETURNING item_id`, [to, Date.now(), job.kind, job.item_id, job.run_id, from]);
    for (const job of rows) {
        const spec = BATCH[job.kind];
        if (!spec) continue;
        const itemId = Number(job.item_id);
        const meter = async (r) => aiService.meter(r, meterFor(spec.workflow, await spec.owner(itemId)));
        if (job.status === 'cancelled') {
            // Its takes were deleted: never applied, never sent again. AI is asked to cancel the batch run (one not yet
            // handed to a provider leaves its queue unpaid); one that answered anyway was charged, so it is metered.
            // While AI does not answer, the row waits, at most until its deadline and the grace.
            const r = (await aiService.cancelRun(job.run_id)) || await aiService.getRun(job.run_id);
            if ((!r || OPEN.has(r.status)) && Date.now() < Number(job.deadline_at) + BATCH_GRACE_MS) continue;
            if (await claim(job, 'cancelled', 'failed')) await meter(r);
            continue;
        }
        if (job.status === 'pending') {
            const r = await aiService.getRun(job.run_id);
            const out = aiService.usable(r);
            if (out) {
                if (!await claim(job, 'pending', 'done')) continue;
                await meter(r);
                if (!(await spec.apply(itemId, jsonOf(job.context), out)).failed) done[spec.count]++;
                continue;
            }
            const ended = r && !OPEN.has(r.status);
            if (!ended && Date.now() < Number(job.deadline_at) + BATCH_GRACE_MS) continue;   // still waiting its turn
            if (done.calls >= maxCalls || !budgetLeft() || !await claim(job, 'pending', 'fallback')) continue;
        } else if (done.calls >= maxCalls || !budgetLeft()) continue;
        // A take it was written from is gone or no longer shown (deleted, hidden, kept out; for a topic page, also no
        // longer Everyone): its words are not sent again.
        if (!await spec.kept(itemId, jsonOf(job.context))) { await claim(job, 'fallback', 'failed'); continue; }
        // The one fallback (a restart while it ran resumes it here with the same key: the same run, not a second).
        done.calls++;
        const r = await fallbackRun(job.kind, itemId, jsonOf(job.input), `${job.run_key}:fallback`, jsonOf(job.context));
        const out = aiService.usable(r);
        if (!await claim(job, 'fallback', out ? 'done' : 'failed')) {
            // Cancelled while it ran (its takes were deleted): paid for, so metered; never applied.
            if (await db.get("SELECT 1 FROM rundown_ai_jobs WHERE kind = ? AND item_id = ? AND run_id = ? AND status = 'cancelled'", [job.kind, job.item_id, job.run_id])) await meter(r);
            continue;
        }
        // Metered after the claim: a restart before it replays the same run and meters it here, once.
        await meter(r);
        if (!(await spec.apply(itemId, jsonOf(job.context), out)).failed) done[spec.count]++;
    }
    return done;
}
/** Topics with 2+ live takes not covered/skipped by the latest summary (or legacy count fallback), rewritten at most every 2 h. */
async function staleTopics(limit, now = Date.now()) {
    const cutoff = sqlTime(now - TOPIC_REFRESH_MS);
    return await db.all(`SELECT t.id FROM rundown_topics t
        WHERE t.status = 'live' AND t.takes >= 2 AND (t.summary_at IS NULL OR t.summary_at <= ?)
          AND NOT EXISTS (SELECT 1 FROM rundown_ai_jobs j WHERE j.kind = 'topic' AND j.item_id = t.id AND j.status IN ('pending', 'fallback', 'cancelled'))
          AND (
            (EXISTS (SELECT 1 FROM rundown_topic_summary_takes c WHERE c.topic_id = t.id)
              AND (SELECT COUNT(*) FROM rundown_segments s WHERE s.topic_id = t.id AND s.status = 'live'
                   AND NOT EXISTS (SELECT 1 FROM rundown_topic_summary_takes c WHERE c.topic_id = t.id AND c.take_id = s.id)) >= ?)
            OR (NOT EXISTS (SELECT 1 FROM rundown_topic_summary_takes c WHERE c.topic_id = t.id)
              AND t.takes - t.summary_takes >= ?)
          )
        ORDER BY t.streamers DESC, t.takes DESC, t.last_seen_at DESC LIMIT ?`,
    [cutoff, TOPIC_REFRESH_TAKES, TOPIC_REFRESH_TAKES, limit]);
}

// ── The tick ─────────────────────────────────────────────────
async function tick() {
    if (_busy || !await enabled() || !await aiOn()) return { skipped: true };
    _busy = true;
    const done = { segments: 0, episodes: 0, topics: 0, queued: 0, calls: 0 };
    try {
        // Batch answers first: they are paid for already, and a due fallback counts as a call.
        const collected = await collectBatches(CALLS_PER_TICK);
        let calls = collected.calls;
        done.topics += collected.topics;
        done.episodes += collected.episodes;
        for (const stream of await candidates()) {
            if (calls >= CALLS_PER_TICK || !budgetLeft() || !await aiOn()) break;
            const user = await db.get('SELECT id, username, display_name FROM users WHERE id = ?', [stream.user_id]);
            if (!user || await optedOut(user.id)) { await setProgress(stream.id, stream.read_to_sec, 1); continue; }
            const r = await readStretch(stream, user);
            if (r.called) { calls++; done.segments += r.kept || 0; continue; }
            // Read to the end and over: the episode.
            if (!Number(stream.is_live)) {
                const fresh = await db.get('SELECT read_to_sec FROM rundown_progress WHERE stream_id = ?', [stream.id]);
                const left = await db.get("SELECT COUNT(*) AS n FROM stream_timeline_events WHERE stream_id = ? AND kind = 'speech' AND start_sec > ?", [stream.id, fresh ? fresh.read_to_sec : -1]);
                if (!Number(left && left.n)) {
                    if (!await aiOn()) break;
                    const e = await writeEpisode({ ...stream, read_to_sec: fresh ? fresh.read_to_sec : stream.read_to_sec }, user);
                    if (e.called) { calls++; if (e.pending) done.queued++; else if (e.episode) done.episodes++; }
                }
            }
        }
        for (const t of await staleTopics(Math.max(0, CALLS_PER_TICK - calls))) {
            if (!budgetLeft() || !await aiOn()) break;
            const r = await refreshTopic(t.id);
            if (r.called) { calls++; if (r.pending) done.queued++; else if (!r.failed) done.topics++; }
        }
        done.calls = calls;
    } finally { _busy = false; }
    if (done.segments || done.episodes || done.topics || done.queued) console.log(`[Rundown] ${done.segments} segment(s), ${done.episodes} episode(s), ${done.topics} topic page(s) from ${done.calls} AI call(s)${done.queued ? `, ${done.queued} write-up(s) queued in the batch class` : ''}`);
    return done;
}

function start() {
    if (_job) return;
    _job = require('../utils/jobs').every('rundown-desk', TICK_MS, () => tick().catch((e) => console.warn('[Rundown] desk:', e.message)), { initialDelayMs: 60_000, jitterMs: 20_000 });
    console.log(`[Rundown] desk started (every ${TICK_MS / 60000} min; at most ${CALLS_PER_TICK} AI calls a tick, ${CALLS_PER_HOUR} an hour)`);
}
function stop() { if (typeof _job === 'function') _job(); _job = null; }

module.exports = { start, stop, tick, opened, candidates, readStretch, writeEpisode, refreshTopic, collectBatches, keepSegments, topicFor, nextStretch, ready, optedOut, forgetVod, ensureShare, knownTopics, staleTopics, MAX_LINES, KNOWN_TOPICS, TOPIC_REFRESH_MS, TOPIC_REFRESH_TAKES, _test: { reset() { _calls = []; _announced = []; _fails = new Map(); _repeated = { at: 0, set: new Set() }; _langs = new Map(); _people = { at: 0, entries: [] }; _chat = new Map(); _unanswered = new Map(); } } };
