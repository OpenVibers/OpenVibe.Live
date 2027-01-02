'use strict';
/**
 * Who came from where, after a stream: the recap card (LIVE_AUDIENCE_RECAP, off unless 1).
 *
 * When a session OpenRestream counted has ended, it sends openre.session.audience (OpenRestream #729, schema
 * docs/capabilities-proposal/events/openre.session.audience.v1.json there) on the openre.session.* subscription Live
 * already has (server/openre/mirror.js). Each place that was on (openvibe, twitch, kick …) comes with its viewers on
 * average and at most, minutes watched (an estimate, and it says so) and, for an outside platform, chat lines, people
 * who wrote, how many of them wrote before and paid lines. A number a place did not give is null: it is kept null and
 * said by the place's name, never guessed.
 *
 *   record(event)                one event → one row of openre_session_audience (migration 0120), only for a session
 *                                Live mirrored into a stream, whose slot is served by the event's OpenRestream stream
 *   forStream(userId, streamId)  the card for the streamer's own stream (or their newest one with a card): null for
 *                                another person's stream; { recap: null } when off, when there is none, or when only
 *                                one place was on (there is nothing to compare). A broadcast that was resumed has one
 *                                session per stream part (streams.broadcast_id): the card adds all its parts up, one
 *                                line per place for the whole broadcast (addUp).
 *
 * Shown on Go live's end screen and the dashboard's Where from tab (public/js/audience-recap.js). Nobody is sent to
 * openre.stream: the last 30 days are in the same tab (server/openre/audience-days.js). Counts only: no name, no text.
 */
const db = require('../db/database');

const SESSION_RE = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const STREAM_RE = /^std_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLACE_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_PLACES = 24;
const MAX_PARTS = 48;
const KEEP_DAYS = 180;

const enabled = () => process.env.LIVE_AUDIENCE_RECAP === '1';
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const parse = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const fmt = (n) => n.toLocaleString('en-US');
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

/** One place of the event as Live keeps it (only counts and the place's name), or null when it is not one. Kept rows
 *  are read back through it too. */
function placeOf(p) {
    if (!p || typeof p !== 'object' || !PLACE_RE.test(String(p.place || ''))) return null;
    const c = p.chat && typeof p.chat === 'object' ? p.chat : null;
    const chat = c && count(c.lines) != null && count(c.people) != null
        // Absent stays null (paid is left out when there were none): said only when there is a number above 0.
        ? { lines: c.lines, people: c.people, wrote_before: count(c.wrote_before), paid: count(c.paid) } : null;
    const w = p.minutes_watched && typeof p.minutes_watched === 'object' ? p.minutes_watched : null;
    return {
        place: p.place,
        name: String(p.name || p.place).replace(/[\u0000-\u001f]/g, '').slice(0, 40) || p.place,
        average: count(p.average),
        peak: count(p.peak),
        // { value, estimate: true, sampled_minutes } in the event; Live keeps the value (the card says it is an
        // estimate) and the minutes it was counted in, which weigh the parts of a resumed broadcast (addUp).
        minutes_watched: w ? count(w.value) : count(p.minutes_watched),
        sampled: w ? count(w.sampled_minutes) : count(p.sampled),
        chat,
    };
}

const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
const most = (list) => (list.length ? Math.max(...list) : null);

/** The parts of one broadcast (each a list of places) → one line per place for the whole broadcast. Viewers on
 *  average are the minutes watched over the minutes counted when every part gave both, else the parts' averages
 *  side by side; at most is the highest part. Chat lines and paid messages add up; people can have written in more
 *  than one part, so the card says "at least" the most of one part, never a sum that counts someone twice. */
function addUp(parts) {
    if (parts.length === 1) return parts[0];
    const by = new Map();
    for (const places of parts) {
        for (const p of places) (by.get(p.place) || by.set(p.place, []).get(p.place)).push(p);
    }
    return [...by.values()].map((ps) => {
        const given = ps.filter((p) => p.average != null);
        const weighed = given.every((p) => p.minutes_watched != null && p.sampled);
        const watched = ps.filter((p) => p.minutes_watched != null);
        const chats = ps.map((p) => p.chat).filter(Boolean);
        const known = (k) => chats.filter((c) => c[k] != null).map((c) => c[k]);
        return {
            place: ps[0].place,
            name: ps[ps.length - 1].name,
            average: !given.length ? null : weighed
                ? Math.round(sum(given, (p) => p.minutes_watched) / sum(given, (p) => p.sampled))
                : Math.round(sum(given, (p) => p.average) / given.length),
            peak: most(ps.filter((p) => p.peak != null).map((p) => p.peak)),
            minutes_watched: watched.length ? sum(watched, (p) => p.minutes_watched) : null,
            sampled: sum(ps, (p) => p.sampled || 0) || null,
            chat: !chats.length ? null : {
                lines: sum(chats, (c) => c.lines), people: most(chats.map((c) => c.people)), wrote_before: most(known('wrote_before')),
                paid: known('paid').length ? sum(known('paid'), (n) => n) : null, at_least: chats.length > 1,
            },
        };
    });
}

/** Apply one openre.session.audience event (inside the mirror's inbox transaction). */
async function record(event) {
    if (!enabled()) return { outcome: 'ignored' };
    const p = (event && event.payload) || {};
    if (!SESSION_RE.test(String(p.session_id || '')) || !STREAM_RE.test(String(p.stream_id || '')) || !Array.isArray(p.places)) return { outcome: 'ignored' };
    // Only a session Live mirrored into one of its streams, and only when that stream's slot is served by the stream
    // the event names: an answer about another stream never lands on this one.
    const bound = await db.get(`SELECT o.stream_id, ms.openre_stream_id FROM openre_sessions o
        JOIN streams s ON s.id = o.stream_id JOIN managed_streams ms ON ms.id = o.managed_stream_id
        WHERE o.session_id = ?`, [p.session_id]);
    if (!bound || bound.openre_stream_id !== p.stream_id) return { outcome: 'not_mirrored' };
    const places = p.places.slice(0, MAX_PLACES).map(placeOf).filter(Boolean);
    const minutes = count(p.minutes) || 0;
    await db.run(`INSERT INTO openre_session_audience (session_id, stream_id, openre_stream_id, minutes, places)
        VALUES (?, ?, ?, ?, ?::jsonb)
        ON CONFLICT (session_id) DO UPDATE SET stream_id = excluded.stream_id, openre_stream_id = excluded.openre_stream_id,
            minutes = excluded.minutes, places = excluded.places, received_at = ov_now()`,
    [p.session_id, bound.stream_id, p.stream_id, minutes, JSON.stringify(places)]);
    await db.run(`DELETE FROM openre_session_audience WHERE received_at < datetime('now', '-${KEEP_DAYS} days')`);
    return { outcome: 'recorded' };
}

/** A place's numbers in plain words, and what it did not give ("viewers", "chat"), named, never guessed. `before` is
 *  how the card says who wrote before (the 30 days before a stream, or before in the days view). */
function said(p, { before = 'wrote here in the 30 days before' } = {}) {
    const seen = [];
    if (p.average != null) seen.push(`${fmt(p.average)} watching on average`);
    if (p.peak != null) seen.push(`${fmt(p.peak)} at most`);
    if (p.minutes_watched != null) seen.push(`about ${plural(p.minutes_watched, 'minute', 'minutes')} watched`);
    let chat = '';
    if (p.chat) {
        const least = p.chat.at_least ? 'at least ' : '';
        chat = `${plural(p.chat.lines, 'chat line', 'chat lines')} from ${least}${plural(p.chat.people, 'person', 'people')}`;
        if (p.chat.wrote_before) chat += `, ${least}${fmt(p.chat.wrote_before)} of them ${before}`;
        if (p.chat.paid) chat += `, ${plural(p.chat.paid, 'paid message', 'paid messages')}`;
    }
    const missing = [];
    if (p.average == null) missing.push('viewers');
    // OpenVibe's own chat is OpenVibe.Chat's to count (the report's chat numbers): not a number left out.
    if (!p.chat && p.place !== 'openvibe') missing.push('chat');
    const text = [seen.join(', '), chat].filter(Boolean).map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('. ');
    return { text: text ? `${text}.` : '', missing };
}

/** One sentence on top, only when two places gave viewers and one brought clearly more. */
function top(places) {
    const counted = places.filter((p) => p.average != null).sort((a, b) => b.average - a.average);
    if (counted.length < 2 || counted[0].average <= counted[1].average) return null;
    return `${counted[0].name} brought the most people: ${fmt(counted[0].average)} watching on average.`;
}

async function forStream(userId, streamId = null) {
    const asked = streamId != null ? await db.get('SELECT id, COALESCE(broadcast_id, id) AS broadcast FROM streams WHERE id = ? AND user_id = ?', [streamId, userId]) : null;
    if (streamId != null && !asked) return null;
    if (!enabled()) return { recap: null };
    // The broadcast the stream is a part of (a resumed broadcast has one session per part), else the newest with a card.
    const newest = asked || await db.get(`SELECT s.id, COALESCE(s.broadcast_id, s.id) AS broadcast
        FROM openre_session_audience a JOIN streams s ON s.id = a.stream_id WHERE s.user_id = ?
        ORDER BY a.received_at DESC, a.session_id DESC LIMIT 1`, [userId]);
    const rows = newest ? await db.all(`SELECT a.minutes, a.places, s.title FROM openre_session_audience a
        JOIN streams s ON s.id = a.stream_id WHERE s.user_id = ? AND COALESCE(s.broadcast_id, s.id) = ?
        ORDER BY s.id, a.received_at, a.session_id LIMIT ${MAX_PARTS}`, [userId, newest.broadcast]) : [];
    const parts = rows.map((r) => parse(r.places).map(placeOf).filter(Boolean)).filter((ps) => ps.length);
    const places = parts.length ? addUp(parts) : [];
    // One place alone is already in the stream's own numbers: the card is for comparing.
    if (places.length < 2) return { recap: null };
    places.sort((a, b) => (b.average ?? -1) - (a.average ?? -1));
    const high = Math.max(1, ...places.map((p) => p.average || 0));
    return {
        recap: {
            stream_id: Number(newest.id),
            title: rows[0].title || null,
            minutes: sum(rows, (r) => Number(r.minutes) || 0),
            parts: parts.length,
            top: top(places),
            places: places.map(({ sampled, ...p }) => ({ ...p, share: p.average == null ? null : Math.round((p.average / high) * 100), ...said(p) })),
        },
    };
}

module.exports = { enabled, record, forStream, placeOf, addUp, said, count };
