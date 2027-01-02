'use strict';
/**
 * Who came from where over the last 30 days, in the dashboard's Where from tab (LIVE_AUDIENCE_RECAP, off unless 1).
 *
 * Live leads and OpenRestream counts behind it: nobody is sent to openre.stream. Live's server asks OpenRestream's
 * GET /api/v1/streams/:id/audience?days=30&tz= (OpenRestream #735, server/audience-days.js there) through the client
 * Live already has (openre-client.js, grant openre.stream.read, which Live already holds: no new grant), in the
 * streamer's name (X-OV-Subject), for the OpenRestream stream of their own slot only. One call waits 2 s at most, and
 * each answer is kept 60 s per slot and time zone.
 *
 *   zoneOf(tz)                        the browser's time zone as the runtime names it, or null when it is not one
 *   forStream(userId, streamId, tz)   null for another person's stream (404), else { days: null } while there is
 *                                     nothing to show (off, OpenRestream not configured here, no subject, the slot has
 *                                     no OpenRestream stream, its switch off: 404 openre.audience_off, nothing counted
 *                                     yet, no answer in 2 s) and the box stays hidden; else { days: view }
 *
 * The view: each place from the one that brought the most with its bar and its numbers in plain words, and by its
 * name what it did not give (never guessed); the week by hour in the streamer's time zone; what brought the most by
 * title and category from 5 streams on, else how many streams are missing.
 */
const db = require('../db/database');
const client = require('./openre-client');
const recap = require('./audience-recap');

const WAIT_MS = 2000;
const KEEP_MS = 60_000;
const KEEP_MAX = 500;
const TOP = 5;
const STREAM_RE = /^std_[0-9A-HJKMNP-TV-Z]{26}$/;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_NAMES = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];

const kept = new Map();   // `${std_ id}|${time zone}` → { at, answer: Promise<view | null> }
let now = () => Date.now();
const { count } = recap;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().replace(/[\u0000-\u001f]/g, '').slice(0, max) : null);
const two = (n) => String(n).padStart(2, '0');

/** The time zone asked for as the runtime names it ('UTC' when none was sent), or null when it is not one. */
function zoneOf(tz) {
    if (tz === undefined || tz === '') return 'UTC';
    if (typeof tz !== 'string' || tz.length > 64) return null;
    try { return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone; } catch { return null; }
}

/** One place of OpenRestream's answer as the box shows it. */
function placeOf(p) {
    const base = recap.placeOf(p);
    if (!base) return null;
    const not = Array.isArray(p.not_given) ? p.not_given : [];
    const part = not.find((n) => n && n.what === 'viewers_in_part');
    const place = { ...base, streams: count(p.streams) || 0, part_minutes: part ? count(part.minutes) : null };
    const { text: said, missing } = recap.said(place, { before: 'had written there before' });
    return { ...place, text: said, missing };
}

/** The week by hour: 7 rows (Monday first) of 24 hours, each the viewers on average then or null (never live then). */
function weekOf(w) {
    const rows = Array.isArray(w && w.hours) && w.hours.length === 7 ? w.hours : null;
    const hours = WEEKDAYS.map((_, d) => Array.from({ length: 24 }, (__, hr) => {
        const c = rows && Array.isArray(rows[d]) ? rows[d][hr] : null;
        return c && typeof c === 'object' ? count(c.average) : null;
    }));
    const cells = hours.flatMap((row, d) => row.map((v, hr) => ({ d, hr, v }))).filter((c) => c.v != null).sort((a, b) => b.v - a.v);
    const max = cells.length ? cells[0].v : 0;
    // One tip, only when the numbers carry it: one hour clearly ahead of the next.
    const best = cells.length >= 2 && cells[0].v > cells[1].v && cells[0].v > 0
        ? `Most watch on ${DAY_NAMES[cells[0].d]} at ${two(cells[0].hr)}:00: ${cells[0].v.toLocaleString('en-US')} on average.` : null;
    return { weekdays: WEEKDAYS, hours, max, best, counted: cells.length };
}

function broughtOf(b, streams) {
    if (!b || b.given !== true) {
        const missing = count(b && b.missing);
        return { given: false, streams, missing: missing != null ? missing : Math.max(0, 5 - streams) };
    }
    const list = (rows, key, none) => (Array.isArray(rows) ? rows : []).slice(0, TOP).map((r) => ({
        name: text(r && r[key], 120) || none, streams: count(r && r.streams) || 0, average: count(r && r.average),
    }));
    return { given: true, titles: list(b.titles, 'title', 'No title'), categories: list(b.categories, 'category', 'No category') };
}

/** OpenRestream's answer → the box's view, or null when nothing was counted in the days. */
function viewOf(a, streamId) {
    if (!a || a.stream_id !== streamId) return null;
    const streams = count(a.streams) || 0;
    const places = (Array.isArray(a.places) ? a.places : []).slice(0, 24).map(placeOf).filter(Boolean);
    if (!streams || !places.length) return null;
    places.sort((x, y) => (y.average ?? -1) - (x.average ?? -1));
    const high = Math.max(1, ...places.map((p) => p.average || 0));
    return {
        days: count(a.days) || 30, time_zone: text(a.time_zone, 64), streams,
        places: places.map(({ sampled, ...p }) => ({ ...p, share: p.average == null ? null : Math.round((p.average / high) * 100) })),
        week: weekOf(a.week),
        brought: broughtOf(a.brought, streams),
    };
}

async function ask(streamId, subject, tz) {
    try {
        const q = new URLSearchParams({ days: '30', tz });
        const r = await client.request('GET', `/api/v1/streams/${encodeURIComponent(streamId)}/audience?${q}`, { subject, timeoutMs: WAIT_MS, deadlineMs: WAIT_MS });
        return viewOf(r && r.audience, streamId);
    } catch (err) {
        // Its switch off (404 openre.audience_off) or the stream not there: nothing to show, said nowhere.
        if (err.status !== 404) console.warn('[AudienceDays] OpenRe.Stream did not answer:', err.code || err.status || err.message);
        return null;
    }
}

async function forStream(userId, streamId, tz) {
    // The slot of the streamer's own stream, or of their newest stream on a slot OpenRestream serves.
    const slot = await db.get(`SELECT s.id, ms.openre_stream_id FROM streams s
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id AND ms.user_id = s.user_id
        WHERE s.user_id = ? ${streamId != null ? 'AND s.id = ?' : 'AND ms.openre_stream_id IS NOT NULL'}
        ORDER BY s.id DESC LIMIT 1`, streamId != null ? [userId, streamId] : [userId]);
    if (streamId != null && !slot) return null;
    if (!recap.enabled() || !client.enabled() || !slot || !STREAM_RE.test(String(slot.openre_stream_id || ''))) return { days: null };
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return { days: null };
    const key = `${slot.openre_stream_id}|${tz}`;
    let hit = kept.get(key);
    if (!hit || now() - hit.at >= KEEP_MS) {
        kept.delete(key);
        if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value);
        hit = { at: now(), answer: ask(slot.openre_stream_id, subject, tz) };
        kept.set(key, hit);
    }
    return { days: await hit.answer };
}

function _reset({ clock } = {}) { kept.clear(); now = clock || (() => Date.now()); }

module.exports = { zoneOf, forStream, viewOf, WAIT_MS, KEEP_MS, _reset };
