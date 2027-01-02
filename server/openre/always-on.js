'use strict';
/**
 * Always on in the Restream tab (LIVE_RERUNS, off by default): the person switches it on for their own slot and picks
 * what plays. Live passes GET and PUT on to OpenRestream's /api/v1/streams/:id/always-on (server/always-on.js there)
 * for the slot's stream, in the person's name (X-OV-Subject); OpenRestream checks the plan and that the stream is theirs.
 * Only a slot OpenRestream takes in (ingest_authority 'openre'): the ones whose reruns Live shows (server/openre/reruns.js).
 *
 *   read(userId, slotId)         null while there is nothing to show (switch off, no stream there, off there), else view
 *   save(userId, slotId, body)   { on, recordings, hours, time_zone } → view. When OpenRestream does not answer the PUT,
 *                                the plan is read back: saved (the view), not saved (always_on.away, nothing changed), or
 *                                not known (always_on.unknown).
 * view: { on, recordings (the chosen ids, in order), hours, time_zone, choices, places, now, playing }. Whatever list
 * OpenRestream gives is drawn: each choice keeps only the fields below, and anything else it says is left out.
 * A refusal is an AlwaysOnError with a status and plain words.
 */
const db = require('../db/database');
const client = require('./openre-client');
const { authorityOf } = require('./authority');

const ID = /^[\w.:-]{1,80}$/;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const iso = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

class AlwaysOnError extends Error {
    constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}
const OFF = () => new AlwaysOnError(404, 'Always on is not on here right now.', 'always_on.off');

/** The OpenRestream stream of this person's own slot, and their subject; null when Always on does not apply. */
async function streamOf(userId, slotId) {
    if (!require('./reruns').shown()) throw OFF();
    const slot = Number.isInteger(slotId) ? await db.getManagedStreamById(slotId) : null;
    if (!slot || slot.user_id !== Number(userId)) throw new AlwaysOnError(403, 'That is not your stream.', 'always_on.not_yours');
    if (authorityOf(slot) !== 'openre') return null;
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return null;
    const def = slot.openre_stream_id ? { id: slot.openre_stream_id } : await client.streamForSlot(slot.id).catch(() => null);
    return def && typeof def.id === 'string' && def.id ? { subject, userId: Number(userId), path: `/api/v1/streams/${encodeURIComponent(def.id)}/always-on` } : null;
}

/** OpenRestream's words for a plan it refused, as the person can act on them. */
function refused(err) {
    const d = String((err.body && err.body.detail) || err.message || '');
    if (err.code === 'openre.record_only') return new AlwaysOnError(409, 'This stream only records and never goes out, so it has no reruns.', 'always_on.record_only');
    if (/^recordings/.test(d)) return new AlwaysOnError(400, 'One of those recordings cannot be played any more. Choose again.', 'always_on.invalid');
    if (/^hours/.test(d)) return new AlwaysOnError(400, 'Check the hours: each needs a day, and a start and an end that are not the same.', 'always_on.invalid');
    if (/^time_zone/.test(d)) return new AlwaysOnError(400, 'Your time zone was not understood. Choose Any time, or try another browser.', 'always_on.invalid');
    return new AlwaysOnError(400, 'That was not saved. Check what you chose and try again.', 'always_on.invalid');
}

async function ask(method, s, body) {
    try {
        return await client.request(method, s.path, { body, subject: s.subject });
    } catch (err) {
        if (err.status === 404 && err.code === 'openre.always_on_off') throw OFF();
        if (err.status === 403 || err.status === 404) throw new AlwaysOnError(404, 'This stream is not on OpenRe.Stream any more. Reload the page.', 'always_on.gone');
        if (err.status === 400 || err.status === 409) throw refused(err);
        throw new AlwaysOnError(502, 'Always on could not be reached right now. Nothing changed. Try again soon.', 'always_on.away');
    }
}

/** Pictures of the person's own recordings in Media, by Media's id (one list read; none when Media does not answer). */
async function picturesOf(userId) {
    const media = require('../media-client');
    const out = new Map();
    try {
        const r = await media.listVods({ user_id: userId, include_private: 1, limit: 100 }, { timeoutMs: 2500 });
        for (const v of (r && Array.isArray(r.vods) ? r.vods : [])) if (v && v.thumbnail_url) out.set(String(v.id), media.publicUrl(v.thumbnail_url));
    } catch { /* no pictures: the rows show the film mark */ }
    return out;
}

function choice(r, pictures) {
    if (!r || typeof r.id !== 'string' || !ID.test(r.id)) return null;
    const vod = r.media && r.media.vod_id != null ? String(r.media.vod_id) : null;
    const picture = text(r.thumbnail_url, 500) || (vod && pictures.get(vod)) || null;
    const seconds = Number(r.duration_seconds);
    return {
        id: r.id, title: text(r.title, 140), recorded_at: iso(r.recorded_at),
        duration_seconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null,
        picture: picture && /^(https:\/\/|\/)/.test(picture) ? picture : null,
        offered: r.offered === false ? false : r.offered === true ? true : null, why_not: r.offered === false ? text(r.why_not, 200) : null,
    };
}

async function view(a, s) {
    const plan = (a && a.always_on) || {};
    const list = Array.isArray(a && a.recordings) ? a.recordings : [];
    const pictures = list.length ? await picturesOf(s.userId) : new Map();
    const now = (a && a.now) || {};
    return {
        on: plan.on === true,
        recordings: (Array.isArray(plan.recordings) ? plan.recordings : []).filter((id) => typeof id === 'string' && ID.test(id)),
        hours: (Array.isArray(plan.hours) ? plan.hours : []).filter((h) => h && Array.isArray(h.days)).map((h) => ({ days: h.days.filter(Number.isInteger), from: String(h.from || ''), to: String(h.to || '') })),
        time_zone: text(plan.time_zone, 64) || 'UTC',
        choices: list.map((r) => choice(r, pictures)).filter(Boolean),
        places: (Array.isArray(a && a.places) ? a.places : []).filter((p) => p && text(p.name, 80))
            .map((p) => ({ name: text(p.name, 80), reruns: p.reruns === true, why: text(p.why, 200) })),
        now: { plays: now.plays === true, why: text(now.why, 300) },
        playing: Boolean(a && a.playing),
    };
}

async function read(userId, slotId) {
    const s = await streamOf(userId, slotId).catch((err) => { if (err.code === 'always_on.off') return null; throw err; });
    if (!s) return null;
    try {
        return await view(await ask('GET', s), s);
    } catch (err) {
        if (err.code === 'always_on.off') return null;
        throw err;
    }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
async function save(userId, slotId, b = {}) {
    if (typeof b.on !== 'boolean') throw new AlwaysOnError(400, 'Switch it on or off.', 'always_on.invalid');
    const recordings = Array.isArray(b.recordings) ? b.recordings : [];
    if (recordings.length > 50 || !recordings.every((id) => typeof id === 'string' && ID.test(id))) throw new AlwaysOnError(400, 'Choose at most 50 recordings.', 'always_on.invalid');
    const hours = Array.isArray(b.hours) ? b.hours : [];
    if (hours.length > 14 || !hours.every((h) => h && Array.isArray(h.days) && h.days.length && HHMM.test(h.from) && HHMM.test(h.to))) {
        throw new AlwaysOnError(400, 'Check the hours: each needs a day, and a start and an end.', 'always_on.invalid');
    }
    const s = await streamOf(userId, slotId);
    if (!s) throw new AlwaysOnError(409, 'Always on needs this stream to go through OpenRe.Stream.', 'always_on.not_here');
    const body = { on: b.on, recordings, hours: hours.map((h) => ({ days: h.days, from: h.from, to: h.to })), time_zone: text(b.time_zone, 64) || 'UTC' };
    try {
        return await view(await ask('PUT', s, body), s);
    } catch (err) {
        if (err.code !== 'always_on.away') throw err;   // a refusal: OpenRestream said no before it wrote anything
        // No answer: the plan may have been written and only the reply lost. Read it back before saying anything: the
        // plan as sent is there (saved), another one is (nothing changed), or no answer again (not known).
        let back;
        try { back = await ask('GET', s); } catch { throw UNKNOWN(); }
        if (samePlan(back && back.always_on, body)) return await view(back, s);
        throw err;
    }
}

const UNKNOWN = () => new AlwaysOnError(502, 'Always on did not answer, so it is not known whether that was saved. Reload the page to see what is saved.', 'always_on.unknown');
/** The stored plan is the one sent: OpenRestream keeps each hour's days sorted, each once. */
function samePlan(stored, sent) {
    if (!stored || typeof stored !== 'object') return false;
    const norm = (p) => JSON.stringify({ on: p.on === true, recordings: Array.isArray(p.recordings) ? p.recordings : [],
        hours: (Array.isArray(p.hours) ? p.hours : []).map((h) => ({ days: [...new Set(h && Array.isArray(h.days) ? h.days : [])].sort((x, y) => x - y), from: h && h.from, to: h && h.to })),
        time_zone: p.time_zone || 'UTC' });
    return norm(stored) === norm(sent);
}

module.exports = { read, save, AlwaysOnError };
