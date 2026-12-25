'use strict';
/**
 * vod-notify.js — a finished public recording of a Live stream is said in chat (plan 2026-11-13 §H item 14: "When a
 * stream ends: the VOD, if public, is posted in that channel's chat and in Live's global chat").
 *
 * Media's vod.ready outcome (server/media-proxy/outcomes.js) calls announce(data) with the recording's public row. One
 * line goes to the channel's chat and, when the stream was not 18+, one to global chat:
 *
 *   📼 <name> saved a broadcast: “<title>” (1h 02m) at https://openvibe.live/vod/<id>
 *
 * with metadata { kind: 'vod_link', url, vod_id, title, duration }, which public/js/chat.js draws as an event card
 * (Watch). Live's own /vod/<id> is the address: event cards link only to Live, and it answers 301 to the recording's
 * openvibe.video watch page.
 *
 * Said once: Chat keeps each line's key (vod:link:<id>, vod:link:<id>:global), so a repair that sends vod.ready again
 * posts nothing. Not said: a recording that is not public (its share audience as well as its visibility, the rule of
 * lookups.isPublic: one shared with named people only is not public), an unlisted slot's (unlisted.js: no line in chat;
 * both are asked again right before each attempt to send a line, Chat's retries too, and a failed read counts as a
 * no), one that is not a Live stream's, one under two minutes (a test, a reconnect's sliver), or one ready more than 3 h after its stream ended (a repair's, 12-15). Global chat hears a channel at most once in 30 minutes and six recordings an hour in all;
 * the channel's own chat always hears its own.
 */

const { isPublic: listedForEveryone } = require('./lookups');

const MIN_SECONDS = 120;
// A recording ready long after its stream ended is not news (12-15, the owner, of a column of "Alex saved a broadcast"
// cards for streams of days before: "why is it displaying notifications about old broadcasts?"). Media's repair of
// recordings hidden since their first ready failed (needs_repair) sent their first vod.ready that night, and each was
// said as if just saved. Said only within ANNOUNCE_WITHIN_MS of the stream's end (or while it is still live).
const ANNOUNCE_WITHIN_MS = 3 * 3600 * 1000;
const GLOBAL_GAP_MS = 30 * 60 * 1000;
const GLOBAL_PER_HOUR = 6;

function length(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${Math.max(1, m)} min`;
}

/** A VOD detail is final-ready only when Media says it is no longer recording and its bytes/duration are ready. */
function finalPartReady(vod) {
    if (!vod || typeof vod !== 'object') return false;
    if (vod.is_recording === true || Number(vod.is_recording) === 1) return false;
    if (vod.ready === false || Number(vod.ready) === 0) return false;
    if (vod.readiness && typeof vod.readiness === 'object' && vod.readiness.playable === false) return false;
    const status = vod.status == null ? null : String(vod.status).toLowerCase();
    if (status != null) {
        if (!['ready', 'ok'].includes(status)) return false;
    } else if (!(vod.ready === true || Number(vod.ready) === 1 || (vod.readiness && vod.readiness.playable === true))) {
        return false;
    }
    if (vod.duration_seconds != null && !(Number(vod.duration_seconds) > 0) && !(Number(vod.file_size) > 0)) return false;
    if (vod.duration != null && !(Number(vod.duration) > 0) && !(Number(vod.file_size) > 0)) return false;
    return true;
}

/** Public for everyone: the share audience, then the visibility (lookups.isPublic, the rule every public list uses). */
function publicVod(vod) {
    return !!vod && typeof vod === 'object' && listedForEveryone(vod);
}

/** The joined-recording part fields Media sends (no readiness); inline fields are only a legacy unit-test fallback. */
function inlinePartReady(part) {
    if (!part || typeof part !== 'object') return false;
    if (part.status != null && !['ready', 'ok'].includes(String(part.status).toLowerCase())) return false;
    if (part.is_recording === true || Number(part.is_recording) === 1) return false;
    if (part.ready === false || Number(part.ready) === 0) return false;
    const d = Number(part.duration_ms);
    return !(Number.isFinite(d) && d <= 0);
}

function createVodNotify({ db, deliver, recordingOf = null, partCountOf = null, base = 'https://openvibe.live', now = () => Date.now(), log = console } = {}) {
    const lastGlobalByChannel = new Map();   // channel user id → when its last recording went to global chat
    let globalTimes = [];                    // when each recording of the last hour went to global chat

    /** Read a VOD detail from Media. `recordingOf` is the VOD-detail reader (it carries `recording` too). */
    async function readVod(vodId) {
        if (!recordingOf) return { available: false };
        try { return { available: true, vod: await recordingOf(vodId) }; }
        catch (error) { return { available: true, error }; }
    }

    /** The joined recording a part belongs to, from Media's VOD detail ({ id, parts, duration_ms, vod_id, this_part }). */
    async function recordingFor(vodId, data) {
        if (data && data.recording && typeof data.recording === 'object') return { rec: data.recording };
        const found = await readVod(vodId);
        if (found.error) return { lookupError: found.error };
        if (!found.available) return { rec: null };
        const vod = found.vod;
        return { rec: vod && vod.recording && typeof vod.recording === 'object' ? vod.recording : null };
    }

    /** How many distinct recorded parts Live's stream history knows for this stream; null when the lookup failed. */
    async function logicalPartCount(streamId) {
        if (partCountOf) {
            try { return Math.max(0, Number(await partCountOf(streamId)) || 0); } catch { return null; }
        }
        try {
            const { parts } = await require('../streaming/stream-history').forStream(Number(streamId));
            return new Set((parts || []).map((p) => Number(p.vod_id)).filter((id) => Number.isSafeInteger(id) && id > 0)).size;
        } catch { return null; }
    }

    /** An unlisted slot's stream is told to nobody (unlisted.js). A read that fails is a yes: a line cannot be taken back. */
    async function unlisted(streamId) {
        try { return Boolean(await db.isStreamUnlisted(streamId)); } catch { return true; }
    }

    /** → { posted: ['channel', 'global'?], why? } */
    async function announce(data) {
        const vodId = Number(data && data.id);
        if (!Number.isSafeInteger(vodId) || vodId <= 0) return { posted: [], why: 'no id' };
        if (!data.stream_id) return { posted: [], why: 'not a Live stream\'s recording' };
        if (await unlisted(data.stream_id)) return { posted: [], why: 'unlisted' };
        if (!publicVod(data)) return { posted: [], why: 'not public' };
        const stream = await db.getStreamById(data.stream_id);
        if (!stream || !stream.user_id) return { posted: [], why: 'no stream' };
        const endedAt = stream.ended_at ? Date.parse(String(stream.ended_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(stream.ended_at)) ? '' : 'Z')) : NaN;
        if (!stream.is_live && Number.isFinite(endedAt) && now() - endedAt > ANNOUNCE_WITHIN_MS) {
            return { posted: [], why: `late: the stream ended ${Math.round((now() - endedAt) / 3600000)} h before it was ready` };
        }
        // One card per broadcast recording, not per recording part (continuity plan: one chat card). Wait for the
        // authoritative end: Media closes the joined recording (no more parts), or the stream has ended with no
        // multi-part recording still to close. A first VOD-ready during reconnect grace has no joined recording yet;
        // posting it standalone would make a second card when the closed recording arrives from recordings.sync close.
        const found = await recordingFor(vodId, data);
        if (found.lookupError) return { posted: [], why: 'recording lookup failed' };
        const rec = found.rec;
        const parts = rec && Array.isArray(rec.parts) ? rec.parts : [];
        const thisPart = rec && rec.this_part && typeof rec.this_part === 'object' ? rec.this_part : null;
        if (!rec) {
            if (stream.is_live) return { posted: [], why: 'stream still live' };
            const count = await logicalPartCount(stream.id);
            if (count == null) return { posted: [], why: 'stream history lookup failed' };
            if (count > 1) return { posted: [], why: 'recording not closed yet' };
        }
        const finalized = rec && rec.state === 'closed';
        if (rec && parts.length > 0 && !finalized) {
            const why = thisPart && Number(thisPart.seq) < parts.length ? 'recording part not last yet' : 'recording not finalized yet';
            return { posted: [], why };
        }
        const recordingId = rec && typeof rec.id === 'string' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(rec.id) && parts.length > 0 ? rec.id : null;
        const wholeVodId = recordingId && Number(rec.vod_id) > 0 ? Number(rec.vod_id) : vodId;
        const details = new Map();
        async function detailOf(id) {
            if (!details.has(id)) details.set(id, await readVod(id));
            return details.get(id);
        }

        // A closed recording can still list a final part whose VOD is growing or processing. Read every part's own
        // VOD detail (the joined-recording parts omit status/is_recording): posting a short snapshot would occupy
        // the recording's dedupe key and drop the full update. Lookup errors defer rather than publish unverified.
        if (rec && finalized && parts.length > 0) {
            if (!recordingOf) {
                if (!parts.every(inlinePartReady)) return { posted: [], why: 'recording part still processing' };
            } else {
                for (const part of parts) {
                    const pid = Number(part && part.vod_id);
                    if (!Number.isSafeInteger(pid) || pid <= 0) return { posted: [], why: 'recording part lookup failed' };
                    const r = await detailOf(pid);
                    if (r.error) return { posted: [], why: 'recording part lookup failed' };
                    if (!r.vod) return { posted: [], why: 'recording part still processing' };
                    if (!finalPartReady(r.vod)) return { posted: [], why: 'recording part still processing' };
                }
            }
        }

        // Recheck the VOD the card actually links to: the first part of a recording (or this VOD), public and final.
        const link = await detailOf(wholeVodId);
        if (link.error) return { posted: [], why: 'card link lookup failed' };
        if (link.available) {
            if (!link.vod) return { posted: [], why: 'card link not ready' };
            if (!publicVod(link.vod)) return { posted: [], why: 'card link not public' };
            if (!finalPartReady(link.vod)) return { posted: [], why: 'card link not ready' };
        }
        const linkSeconds = link.available && link.vod ? Number(link.vod.duration_seconds != null ? link.vod.duration_seconds : link.vod.duration) : NaN;
        const recSeconds = recordingId && Number(rec.duration_ms) > 0 ? Math.round(Number(rec.duration_ms) / 1000) : 0;
        const inputSeconds = Number(data.duration_seconds || data.duration || 0);
        const linkSec = Number.isFinite(linkSeconds) && linkSeconds > 0 ? Math.round(linkSeconds) : 0;
        // For a joined recording, use Media's joined playable duration (recording duration_ms). Part VOD details can
        // carry a longer physical file duration; that must never override the playable length or bypass the minimum.
        const seconds = recordingId
            ? recSeconds
            : (inputSeconds > 0 ? inputSeconds : linkSec);
        if (!(seconds >= MIN_SECONDS)) return { posted: [], why: 'too short' };
        const user = await db.getUserById(stream.user_id);
        const name = (user && (user.display_name || user.username)) || stream.username || 'A streamer';
        const title = String(data.title || stream.title || 'Untitled broadcast').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Untitled broadcast';
        const url = `${String(base).replace(/\/+$/, '')}/vod/${wholeVodId}`;
        const resumes = recordingId ? Math.max(0, parts.length - 1) : 0;
        const message = `\u{1F4FC} ${name} saved a broadcast: “${title}” (${length(seconds)}) at ${url}`.slice(0, 480);
        // The recording's picture for the chat card (12-15: the cards had none); only Media's own thumbnail address.
        const thumb = typeof data.thumbnail_url === 'string' && /^https:\/\/openvibe\.media\/t\/[^?#\s]+$/.test(data.thumbnail_url) ? data.thumbnail_url : undefined;
        // 12-16: the streamer's name for the card (the poster is OpenVibe.Live).
        const metadata = { kind: 'vod_link', url, vod_id: wholeVodId, title, name, duration: Math.round(seconds),
            ...(recordingId ? { recording_id: recordingId, parts: parts.length, resumed: resumes } : {}),
            ...(thumb ? { thumbnail_url: thumb } : {}) };
        const keyBase = recordingId ? `vod:link:rec:${recordingId}` : `vod:link:${vodId}`;
        const line = { user_id: null, username: 'OpenVibe.Live', message, message_type: 'system', metadata };
        // The Media reads above can take seconds: the slot may have been made unlisted meanwhile.
        if (await unlisted(data.stream_id)) return { posted: [], why: 'unlisted' };
        // And again right before every attempt Chat's delivery makes (chat-client prepare): a 5xx or a timeout is
        // retried with the same key for minutes, and the global line waits for the channel one. Made unlisted, private
        // or shared with named people only meanwhile, or a read that fails: that attempt and the rest send nothing.
        const prepare = async (body) => {
            if (await unlisted(data.stream_id)) throw new Error('the slot is unlisted now');
            if (link.available) {
                const fresh = await readVod(wholeVodId);
                if (fresh.error || !publicVod(fresh.vod)) throw new Error('the recording is not public now');
            }
            return body;
        };
        const posted = [];
        try {
            if (await deliver({ ...line, stream_id: stream.id, channel_user_id: stream.user_id, key: keyBase }, { prepare }) !== null) posted.push('channel');
        } catch (e) { if (log && log.warn) log.warn(`[VodNotify] channel line for VOD ${vodId} failed: ${e.message}`); }

        const t = now();
        globalTimes = globalTimes.filter((x) => t - x < 3600_000);
        const nsfw = !!(stream.is_nsfw || stream.force_nsfw);
        const quiet = t - (lastGlobalByChannel.get(stream.user_id) || 0) < GLOBAL_GAP_MS;
        if (!nsfw && !quiet && globalTimes.length < GLOBAL_PER_HOUR) {
            try {
                if (await deliver({ ...line, is_global: true, key: `${keyBase}:global` }, { prepare }) !== null) {
                    lastGlobalByChannel.set(stream.user_id, t);
                    globalTimes.push(t);
                    posted.push('global');
                }
            } catch (e) { if (log && log.warn) log.warn(`[VodNotify] global line for VOD ${vodId} failed: ${e.message}`); }
        }
        return { posted };
    }

    return { announce };
}

let _default = null;
/** The service's own instance: the database, Chat's delivery, Media's VOD detail and the public address. */
function announce(data) {
    if (!_default) {
        let base = 'https://openvibe.live';
        try { base = String(require('../config').baseUrl || base); } catch { /* the public address */ }
        _default = createVodNotify({
            db: require('../db/database'),
            deliver: (b, opts) => require('../chat/chat-delivery').message(b, opts),
            recordingOf: (vodId) => require('../media-client').getVod(vodId),
            base,
        });
    }
    return _default.announce(data);
}

module.exports = { createVodNotify, announce, length, MIN_SECONDS, GLOBAL_GAP_MS, GLOBAL_PER_HOUR, ANNOUNCE_WITHIN_MS };
