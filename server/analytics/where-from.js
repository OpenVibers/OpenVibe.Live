'use strict';
/**
 * Who came from where (the owner's plan of 2027-01-01, "which platform, title and hour brought people").
 *
 * A slot's switch in Go live (managed_streams.where_from, off to begin with) keeps, once a minute while it is live,
 * how many watch on each place (stream_where_minutes, migration 0111): OpenVibe's own people (never AI viewers) and
 * each platform the slot restreams to, as that platform counts them: the same reading the channel page shows
 * (viewer-totals.liveCounts: Live's restreams and OpenRestream's destination viewers). A place that gives no number is
 * kept as null and shown as "no number", never as a guess. Only counts are kept: nothing about a single person.
 *
 *   tick()                          one minute's counts for every live slot whose switch is on
 *   report(userId, streamId, opts)  the streamer's page: one stream minute by minute, its moments (title and
 *                                   category changes), each place's peak and average, one plain sentence, and the
 *                                   last 30 days side by side by title, category and hour; null for anybody else's
 */
const db = require('../db/database');

const TICK_MS = 60_000;
const KEEP_DAYS = 180;
const NAMES = { openvibe: 'OpenVibe', twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', custom: 'Other places' };
const minuteOf = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
const parse = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch { return {}; } };
const round1 = (n) => Math.round(n * 10) / 10;

/** { place: count | null } for one live stream. A place counted in parts with one part unknown is unknown. */
function countsOf(ls, c) {
    const out = { openvibe: Math.max(Number(ls.viewer_count) || 0, Number(c && c.sockets) || 0) };
    for (const p of (c && c.ext && c.ext.breakdown) || []) {
        const key = NAMES[p.platform] && p.platform !== 'openvibe' ? p.platform : 'custom';
        const n = Number.isSafeInteger(p.count) && p.count >= 0 ? p.count : null;
        out[key] = !(key in out) ? n : (out[key] == null || n == null ? null : out[key] + n);
    }
    return out;
}

async function tick(now = new Date()) {
    const minute = minuteOf(now);
    const live = await db.all(`SELECT s.* FROM streams s JOIN managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.is_live = 1 AND ms.where_from`);
    let written = 0;
    for (const ls of live) {
        let c;
        try { c = await require('../streaming/viewer-totals').liveCounts(ls); } catch { continue; }
        await db.run(`INSERT INTO stream_where_minutes (stream_id, minute, title, category, counts) VALUES (?, ?, ?, ?, ?::jsonb)
            ON CONFLICT (stream_id, minute) DO NOTHING`, [ls.id, minute, ls.title || null, ls.category || null, JSON.stringify(countsOf(ls, c))]);
        written += 1;
    }
    return written;
}

/** Each place's peak and average over the minutes it gave a number, and how many minutes it gave none. */
function places(minutes) {
    const by = new Map();
    for (const m of minutes) {
        for (const [key, n] of Object.entries(m.counts)) {
            const p = by.get(key) || { place: key, name: NAMES[key] || NAMES.custom, peak: null, sum: 0, counted: 0, unknown: 0 };
            if (n == null) p.unknown += 1;
            else { p.counted += 1; p.sum += n; p.peak = Math.max(p.peak ?? 0, n); }
            by.set(key, p);
        }
    }
    return [...by.values()].map(({ sum, ...p }) => ({ ...p, average: p.counted ? round1(sum / p.counted) : null }))
        .sort((a, b) => (b.average ?? -1) - (a.average ?? -1));
}

/** One plain sentence from the numbers there are; a place without one is named as such, never guessed. */
function sentence(list) {
    const known = list.filter((p) => p.average != null && p.peak > 0);
    const none = list.filter((p) => p.counted === 0).map((p) => p.name);
    const noneText = none.length ? ` ${none.join(' and ')} gave no number.` : '';
    if (!known.length) return `Nobody was counted yet.${noneText}`;
    const [top, next] = known;
    let s = `${top.name} brought the most people: ${top.average} at a time on average, ${top.peak} at most.`;
    if (next) {
        const times = next.average > 0 ? top.average / next.average : null;
        s += times >= 2 ? ` That is ${times < 2.5 ? 'twice' : `${Math.round(times)} times`} as many as on ${next.name}.` : ` ${next.name} came next with ${next.average}.`;
    }
    return s + noneText;
}

/** Title and category changes, the first minute included: where the stream turned. */
function moments(minutes) {
    const out = [];
    let title, category;
    for (const m of minutes) {
        if (m.title !== title) out.push({ minute: m.minute, kind: 'title', text: m.title || '' });
        if (m.category !== category && m.category) out.push({ minute: m.minute, kind: 'category', text: m.category });
        title = m.title; category = m.category;
    }
    return out.slice(0, 50);
}

/**
 * The streamer's own clock: minute ('2027-11-07 08:30', UTC) → minutes since their midnight, as their clock stood then (the
 * hour it gains or loses twice a year belongs to the day it happened, not to today's offset). Asked once per hour of the data.
 */
function clockOf(timeZone) {
    const make = (tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
    let format;
    try { format = make(/^[\w+\-/]{1,64}$/.test(String(timeZone || '')) ? timeZone : 'UTC'); } catch { format = make('UTC'); }
    const hours = new Map();
    return (minute) => {
        const hour = minute.slice(0, 13);
        if (!hours.has(hour)) {
            const at = Object.fromEntries(format.formatToParts(new Date(`${hour.replace(' ', 'T')}:00:00Z`)).map((p) => [p.type, p.value]));
            hours.set(hour, Number(at.hour) * 60 + Number(at.minute));
        }
        return (hours.get(hour) + Number(minute.slice(14, 16))) % 1440;
    };
}

/** Average viewers per place for each title, category and hour (the streamer's own clock), the busiest eight. */
function sideBySide(rows, timeZone) {
    const clock = clockOf(timeZone);
    const groups = { title: new Map(), category: new Map(), hour: new Map() };
    for (const r of rows) {
        const keys = { title: r.title || 'No title', category: r.category || 'No category', hour: `${String(Math.floor(clock(r.minute) / 60)).padStart(2, '0')}:00` };
        for (const [kind, key] of Object.entries(keys)) {
            const g = groups[kind].get(key) || { key, minutes: 0, sums: {}, counted: {} };
            g.minutes += 1;
            for (const [place, n] of Object.entries(r.counts)) {
                if (n == null) continue;
                g.sums[place] = (g.sums[place] || 0) + n;
                g.counted[place] = (g.counted[place] || 0) + 1;
            }
            groups[kind].set(key, g);
        }
    }
    const out = {};
    for (const [kind, map] of Object.entries(groups)) {
        const list = [...map.values()].map((g) => ({ key: g.key, minutes: g.minutes,
            average: Object.fromEntries(Object.keys(g.counted).map((p) => [p, round1(g.sums[p] / g.counted[p])])) }));
        out[kind] = (kind === 'hour' ? list.sort((a, b) => a.key.localeCompare(b.key)) : list.sort((a, b) => b.minutes - a.minutes)).slice(0, kind === 'hour' ? 24 : 8);
    }
    return out;
}

async function report(userId, streamId = null, { timeZone = 'UTC' } = {}) {
    const streams = await db.all(`SELECT s.id, s.title, s.started_at, s.is_live FROM streams s
        WHERE s.user_id = ? AND EXISTS (SELECT 1 FROM stream_where_minutes w WHERE w.stream_id = s.id)
        ORDER BY s.id DESC LIMIT 20`, [userId]);
    const pick = streamId == null ? streams[0] : streams.find((s) => Number(s.id) === Number(streamId));
    if (streamId != null && !pick) return null;
    const read = (rows) => rows.map((r) => ({ minute: r.minute, title: r.title, category: r.category, counts: parse(r.counts) }));
    const minutes = pick ? read(await db.all(`SELECT minute, title, category, counts FROM stream_where_minutes
        WHERE stream_id = ? ORDER BY minute LIMIT 2880`, [pick.id])) : [];
    const since = minuteOf(new Date(Date.now() - 30 * 86400_000));
    const month = read(await db.all(`SELECT w.minute, w.title, w.category, w.counts FROM stream_where_minutes w
        JOIN streams s ON s.id = w.stream_id WHERE s.user_id = ? AND w.minute >= ? ORDER BY w.minute DESC LIMIT 20000`, [userId, since]));
    const list = places(minutes);
    return {
        streams: streams.map((s) => ({ id: Number(s.id), title: s.title, started_at: s.started_at, is_live: Number(s.is_live) === 1 })),
        stream: pick ? { id: Number(pick.id), title: pick.title, started_at: pick.started_at, is_live: Number(pick.is_live) === 1 } : null,
        sentence: pick ? sentence(list) : null,
        places: list,
        names: NAMES,
        minutes,
        moments: moments(minutes),
        side: sideBySide(month, timeZone),
    };
}

function start() {
    const jobs = require('../utils/jobs');
    jobs.every('where-from-minutes', TICK_MS, () => tick(), { initialDelayMs: 30_000, jitterMs: 5_000 });
    jobs.every('where-from-prune', 6 * 3600_000, () => db.run('DELETE FROM stream_where_minutes WHERE minute < ?',
        [minuteOf(new Date(Date.now() - KEEP_DAYS * 86400_000))]), { initialDelayMs: 10 * 60_000, jitterMs: 60_000 });
}

module.exports = { tick, report, start, countsOf, sentence, places, sideBySide, NAMES };
