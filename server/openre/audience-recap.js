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
 *                                one place was on (there is nothing to compare)
 *
 * Shown on Go live's end screen and the dashboard's Where from tab (public/js/audience-recap.js), with a link to
 * OpenRestream's own page for the last 30 days. Counts only: no name, no text.
 */
const db = require('../db/database');

const SESSION_RE = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const STREAM_RE = /^std_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLACE_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_PLACES = 24;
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
    return {
        place: p.place,
        name: String(p.name || p.place).replace(/[\u0000-\u001f]/g, '').slice(0, 40) || p.place,
        average: count(p.average),
        peak: count(p.peak),
        // { value, estimate: true } in the event; Live keeps the value (the card says it is an estimate).
        minutes_watched: p.minutes_watched && typeof p.minutes_watched === 'object' ? count(p.minutes_watched.value) : count(p.minutes_watched),
        chat,
    };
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

/** A place's numbers in plain words, and what it did not give ("viewers", "chat"), named, never guessed. */
function said(p) {
    const seen = [];
    if (p.average != null) seen.push(`${fmt(p.average)} watching on average`);
    if (p.peak != null) seen.push(`${fmt(p.peak)} at most`);
    if (p.minutes_watched != null) seen.push(`about ${plural(p.minutes_watched, 'minute', 'minutes')} watched`);
    let chat = '';
    if (p.chat) {
        chat = `${plural(p.chat.lines, 'chat line', 'chat lines')} from ${plural(p.chat.people, 'person', 'people')}`;
        if (p.chat.wrote_before) chat += `, ${fmt(p.chat.wrote_before)} of them wrote here in the 30 days before`;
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
    if (streamId != null && !await db.get('SELECT 1 FROM streams WHERE id = ? AND user_id = ?', [streamId, userId])) return null;
    if (!enabled()) return { recap: null };
    const row = await db.get(`SELECT a.session_id, a.stream_id, a.openre_stream_id, a.minutes, a.places, s.title
        FROM openre_session_audience a JOIN streams s ON s.id = a.stream_id
        WHERE s.user_id = ?${streamId != null ? ' AND a.stream_id = ?' : ''}
        ORDER BY a.received_at DESC, a.session_id DESC LIMIT 1`, streamId != null ? [userId, streamId] : [userId]);
    const places = row ? parse(row.places).map(placeOf).filter(Boolean) : [];
    // One place alone is already in the stream's own numbers: the card is for comparing.
    if (places.length < 2) return { recap: null };
    places.sort((a, b) => (b.average ?? -1) - (a.average ?? -1));
    const most = Math.max(1, ...places.map((p) => p.average || 0));
    const publicUrl = String(process.env.OPENRE_PUBLIC_URL || 'https://openre.stream').replace(/\/+$/, '');
    return {
        recap: {
            stream_id: Number(row.stream_id),
            title: row.title || null,
            minutes: Number(row.minutes) || 0,
            top: top(places),
            places: places.map((p) => ({ ...p, share: p.average == null ? null : Math.round((p.average / most) * 100), ...said(p) })),
            days_url: `${publicUrl}/streams/${encodeURIComponent(row.openre_stream_id)}/audience`,
        },
    };
}

module.exports = { enabled, record, forStream, placeOf, said };
