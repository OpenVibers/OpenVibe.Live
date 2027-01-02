'use strict';
/**
 * Always on in the Restream tab (LIVE_RERUNS, off by default): the person switches it on for their own slot and picks
 * what plays. Live passes GET and PUT on to OpenRestream's /api/v1/streams/:id/always-on (server/always-on.js there)
 * for the slot's stream, in the person's name (X-OV-Subject); OpenRestream checks the plan and that the stream is theirs.
 * Every slot, whoever takes its stream in: Live shows the reruns of all of them (server/openre/reruns.js). A slot with no
 * stream there yet (most that go live in the browser or with OBS into Live) is drawn from what Live knows: off, its
 * finished public recordings in Media (`live:vod:<id>`, the ids OpenRestream's server/live-recordings.js plays, once Live's
 * lineage answer says the slot is theirs), its places. The first save makes its stream there, as the Restream tab does
 * (authority.js definitionFor): where the person streams to does not change (ingest_authority stays, no new key).
 *
 *   read(userId, slotId)         null while there is nothing to show (switch off, OpenRestream not answering which stream
 *                                is the slot's, off there), else view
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
const { isPublic, finished } = require('../media-proxy/lookups');

const ID = /^[\w.:-]{1,80}$/;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const iso = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

class AlwaysOnError extends Error {
    constructor(status, message, code = null) { super(message); this.status = status; this.code = code; }
}
const OFF = () => new AlwaysOnError(404, 'Always on is not on here right now.', 'always_on.off');

const pathOf = (id) => `/api/v1/streams/${encodeURIComponent(id)}/always-on`;
const NO_LOOKUP = Symbol('not known');

/**
 * This person's own slot, their subject and the path of its stream there (null: it has none yet); null when Always on
 * cannot be asked (no subject, OpenRestream did not say which stream is the slot's).
 */
async function streamOf(userId, slotId) {
    if (!require('./reruns').shown()) throw OFF();
    const slot = Number.isInteger(slotId) ? await db.getManagedStreamById(slotId) : null;
    if (!slot || slot.user_id !== Number(userId)) throw new AlwaysOnError(403, 'That is not your stream.', 'always_on.not_yours');
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return null;
    const def = slot.openre_stream_id ? { id: slot.openre_stream_id } : await client.streamForSlot(slot.id).catch(() => NO_LOOKUP);
    if (def === NO_LOOKUP) return null;
    const id = def && typeof def.id === 'string' && def.id ? def.id : null;
    if (def && !id) return null;
    return { subject, userId: Number(userId), slot, path: id ? pathOf(id) : null };
}

const LIVE_PLACE = { name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' };
/** The places Live itself restreams this slot to (its own rows): a rerun never goes there, only live streams do. */
async function livePlaces(s) {
    if (authorityOf(s.slot) === 'openre' || await require('./restream-by').restreamBy(s.userId) !== 'live') return [];
    const rows = await db.getRestreamDestinationsByUserId(s.userId).catch(() => []) || [];
    return rows.filter((r) => Number(r.enabled) === 1 && (r.managed_stream_id == null || Number(r.managed_stream_id) === s.slot.id))
        .map((r) => ({ name: text(r.name, 80) || text(r.platform, 80) || 'A place', reruns: false, why: 'Live sends only your live streams there, never a rerun.' }));
}

// Media writes its times 'YYYY-MM-DD HH:MM:SS' in UTC.
const utc = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d \d/.test(v) ? `${v.replace(' ', 'T')}Z` : v);
/** The slot's finished public recordings in Media as choices (`live:vod:<id>`); none when Media does not answer. */
async function liveChoices(s, extra = {}) {
    const media = require('../media-client');
    let vods = [];
    try {
        const r = await media.listVods({ user_id: s.userId, managed_stream_id: s.slot.id, order: 'newest', limit: 100 }, { timeoutMs: 2500, whole: true });
        vods = (r && Array.isArray(r.vods) ? r.vods : []).filter((v) => v && /^[1-9]\d{0,19}$/.test(String(v.id)) && Number(v.user_id) === s.userId
            && Number(v.managed_stream_id) === s.slot.id && isPublic(v) && finished(v) && (v.status == null || v.status === 'ready') && !v.audio_only);
    } catch { /* Media not answering: no recordings to choose yet; the card says so */ }
    return vods.map((v) => choice({ id: `live:vod:${v.id}`, title: v.title, recorded_at: utc(v.started_at || v.created_at), duration_seconds: v.duration_seconds,
        thumbnail_url: v.thumbnail_url ? media.publicUrl(v.thumbnail_url) : null, ...extra }, new Map())).filter(Boolean);
}

/** The view of a slot with no stream there yet, from what Live knows: off, its finished public recordings, its places. */
async function fresh(s) {
    return { on: false, recordings: [], hours: [], time_zone: 'UTC', choices: await liveChoices(s), places: [LIVE_PLACE, ...await livePlaces(s)],
        now: { plays: false, why: 'Always on is off.' }, playing: false };
}

/** OpenRestream's words for a plan it refused, as the person can act on them. */
function refused(err) {
    const d = String((err.body && err.body.detail) || err.message || '');
    if (err.code === 'openre.record_only') return new AlwaysOnError(409, 'This stream only records and never goes out, so it has no reruns.', 'always_on.record_only');
    // A stream just made there: its lineage answer from Live (OpenRestream's server/live-recordings.js) is not in yet.
    if (/^recordings/.test(d) && /not confirmed/.test(d)) return new AlwaysOnError(409, 'OpenRe.Stream has not yet confirmed this stream is yours, so it cannot play its recordings. Nothing was saved. Try again in a few minutes.', 'always_on.not_yet');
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
    const own = await livePlaces(s);
    const list = Array.isArray(a && a.recordings) ? a.recordings : [];
    const pictures = list.length ? await picturesOf(s.userId) : new Map();
    const now = (a && a.now) || {};
    const choices = list.map((r) => choice(r, pictures)).filter(Boolean);
    // OpenRestream could not list Live's recordings of the stream yet (its lineage answer for a stream just made comes
    // within the hour, or Media did not answer it): they stay on the card with its reason, not to be ticked until then.
    // Only for a slot Live takes in: an OpenRestream slot's recordings in Media are OpenRestream's own, listed already.
    const held = authorityOf(s.slot) !== 'openre' && a && a.live_recordings && a.live_recordings.listed === false;
    const waiting = held ? (await liveChoices(s, { offered: false, why_not: text(a.live_recordings.why, 200) || 'Not yet: try again in a minute.' }))
        .filter((c) => !choices.some((x) => x.id === c.id)) : [];
    return {
        on: plan.on === true,
        recordings: (Array.isArray(plan.recordings) ? plan.recordings : []).filter((id) => typeof id === 'string' && ID.test(id)),
        hours: (Array.isArray(plan.hours) ? plan.hours : []).filter((h) => h && Array.isArray(h.days)).map((h) => ({ days: h.days.filter(Number.isInteger), from: String(h.from || ''), to: String(h.to || '') })),
        time_zone: text(plan.time_zone, 64) || 'UTC',
        choices: [...choices, ...waiting],
        places: (Array.isArray(a && a.places) ? a.places : []).filter((p) => p && text(p.name, 80))
            .map((p) => ({ name: text(p.name, 80), reruns: p.reruns === true, why: text(p.why, 200) })).concat(own),
        now: { plays: now.plays === true, why: text(now.why, 300) },
        playing: Boolean(a && a.playing),
    };
}

async function read(userId, slotId) {
    const s = await streamOf(userId, slotId).catch((err) => { if (err.code === 'always_on.off') return null; throw err; });
    if (!s) return null;
    if (!s.path) return await fresh(s);
    try {
        return await view(await ask('GET', s), s);
    } catch (err) {
        if (err.code === 'always_on.off') return null;
        throw err;
    }
}

const making = new Map();   // slot id → its stream there being made (one process)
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
    if (!s) throw new AlwaysOnError(502, 'Always on could not be reached right now. Nothing changed. Try again soon.', 'always_on.away');
    if (!s.path) {
        // The first save of a slot with no stream there: made now (or found, when another save made it meanwhile). Two
        // saves at once (two tabs) wait for the same one, so the slot never gets two streams there.
        let def = null;
        if (!making.has(s.slot.id)) making.set(s.slot.id, require('./authority').definitionFor(s.slot, s.subject).finally(() => making.delete(s.slot.id)));
        try { def = await making.get(s.slot.id); } catch { /* below */ }
        if (!def || typeof def.id !== 'string' || !def.id) throw new AlwaysOnError(502, 'Always on could not be reached right now. Nothing changed. Try again soon.', 'always_on.away');
        s.path = pathOf(def.id);
    }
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
