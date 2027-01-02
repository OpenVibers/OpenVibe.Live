'use strict';
/**
 * encoder-captions.js — live captions for a stream that has no studio: OBS or another encoder over RTMP, WHIP without
 * the studio, FFmpeg into JSMPEG. The studio's captions (caption-sessions.js) decode the sound its socket sends; an
 * encoder has no such socket, but the live transcript (timeline-job.js) already decodes its sound, one rolling segment
 * at a time, on the live lane, one decode per stream (transcribe.js). So nothing is decoded here: each final line of
 * that transcript, on a slot whose streamer switched Captions on (managed_streams.encoder_captions, migration 0121),
 * goes the studio's way (broadcast-server.js _relayCaption): to the viewers' players and on to the restreams
 * (openre/captions-out.js), with the language it was decoded in and the wall-clock time it was said.
 *
 * Read after each segment's decode: Off, the stream's end or a studio taking the stream over stop it at the next line.
 * A line said more than lateMs() ago is dropped, never shown late: a transcript that falls behind costs lines, not delay.
 *
 * Viewers of an RTMP or JSMPEG stream watch through HLS, FLV or the canvas player, with no viewer socket: their page
 * opens a captions socket (broadcast-server.js role=captions) while the stream's answer says `captions: true`
 * (markShown). It is never counted as a viewer; streamCaptioned() lets it in.
 *
 * How late: a line waits for its segment to end, then up to the timeline's 2 s poll, then its decode. A captioned
 * stream gets shorter segments (stream-audio.js CAPTION_SEGMENT_SEC, 4 s) while the live lane carries them:
 * segmentSecFor() says which length its capture should run with, and noteDecode() falls back to the usual 10 s for
 * SLOW_HOLD_MS when a short segment's decode took more than half its length or the live lane had decodes waiting.
 * Silence and a muted encoder send nothing (the decoder hears no voice). All of it is behind LIVE_CAPTIONS=1
 * (config.captions.enabled). The words are never logged.
 */
const { sanitizeCue, verifiedLang } = require('./caption-sessions');

const LATE_MS = 30000;          // a line this old when its decode ends is dropped (10 s segments; lateMs for others)
const MAX_LINES = 20;           // lines of one segment at most (a 10 s segment has a handful)
const SLOW_SHARE = 0.5;         // a short segment whose decode takes more than this share of its length is too slow
const SLOW_HOLD_MS = 10 * 60 * 1000;   // then the stream keeps the usual segments this long (no restart ping-pong)

let hooks = null;               // tests: { now, slotOf, relay, studio, stop, captioned, lane }
const _slowUntil = new Map();   // stream id → until when its captions ride the usual segments
const now = () => (hooks && hooks.now ? hooks.now() : Date.now());
const bs = () => require('../streaming/broadcast-server');
const captionsOn = () => !!(require('../config').captions && require('../config').captions.enabled);

/** The stream as it is now: live, whose, and whether its slot's Captions switch is on. */
async function slotOf(streamId) {
    if (hooks && hooks.slotOf) return hooks.slotOf(streamId);
    return require('../db/database').get(`SELECT s.is_live, s.user_id, COALESCE(ms.encoder_captions, false) AS encoder_captions
        FROM streams s JOIN managed_streams ms ON ms.id = s.managed_stream_id WHERE s.id = ?`, [streamId]);
}
const relay = (id, cue, opts) => (hooks && hooks.relay ? hooks.relay(id, cue, opts) : bs()._relayCaption(id, cue, opts));
const hasStudio = (id) => (hooks && hooks.studio ? hooks.studio(id) : bs().isBroadcasterConnected(id));

/** The oldest a line may be when its decode ends: three segments' worth, 12 to 30 s (10 s segments: 30 s). */
function lateMs(segmentSec = 10) {
    const sec = Number(segmentSec) > 0 ? Number(segmentSec) : 10;
    return Math.max(12000, Math.min(LATE_MS, Math.round(sec * 3000)));
}

/** Which of these live streams show captions now: LIVE_CAPTIONS, and the slot's switch on. One read for all of them. */
async function captionedStreamIds(ids) {
    const want = [...new Set((ids || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!captionsOn() || !want.length) return new Set();
    if (hooks && hooks.captioned) return new Set((await hooks.captioned(want)).map(Number));
    try {
        const rows = await require('../db/database').all(`SELECT s.id FROM streams s JOIN managed_streams ms ON ms.id = s.managed_stream_id
            WHERE s.id IN (${want.map(() => '?').join(', ')}) AND s.is_live = 1 AND ms.encoder_captions = true AND ms.user_id = s.user_id`, want);
        return new Set((rows || []).map((r) => Number(r.id)));
    } catch { return new Set(); }
}

/** May a captions socket (broadcast-server.js role=captions) open for this stream? */
async function streamCaptioned(streamId) {
    return (await captionedStreamIds([streamId])).has(Number(streamId));
}

/**
 * A stream's public answer says `captions: true` while its captions show, so an HLS, FLV or JSMPEG player opens its
 * captions socket (stream-player.js). The slot's setting itself stays the streamer's (serializers.js).
 */
async function markShown(streams) {
    const list = (streams || []).filter(Boolean);
    if (!list.length) return;
    const on = await captionedStreamIds(list.filter((s) => s.is_live).map((s) => s.id));
    for (const s of list) { if (on.has(Number(s.id))) s.captions = true; else delete s.captions; }
}

/** The live lane's queue (transcribe.js laneStatus): decodes waiting for a slot. */
function laneQueued() {
    if (hooks && hooks.lane) return hooks.lane();
    try { const st = require('./transcribe').laneStatus(); return Number(st && st.live && st.live.queued) || 0; } catch { return 0; }
}

/**
 * The segment length a stream's capture should run with: `shortSec` while it is captioned and the live lane carries
 * it, else null (the usual length).
 */
function segmentSecFor(streamId, captioned, shortSec) {
    if (!captioned || !(shortSec > 0)) return null;
    if (hasStudio(Number(streamId))) return null;   // the studio's captions come from its own sound (caption-sessions.js)
    const until = _slowUntil.get(Number(streamId));
    if (until && until > now()) return null;
    if (until) _slowUntil.delete(Number(streamId));
    return shortSec;
}

/**
 * One live decode of a stream took `ms` for a segment of `segmentSec` (timeline-job.js). A short segment the lane did
 * not carry (too slow, or decodes waiting behind it) sends the stream back to the usual segments for SLOW_HOLD_MS.
 * Returns true when it did.
 */
function noteDecode(streamId, { ms, segmentSec, usualSec = 10 } = {}) {
    if (!(segmentSec > 0) || segmentSec >= usualSec || !Number.isFinite(ms)) return false;
    if (ms <= segmentSec * 1000 * SLOW_SHARE && laneQueued() === 0) return false;
    _slowUntil.set(Number(streamId), now() + SLOW_HOLD_MS);
    return true;
}

/** Does this server offer the switch? Captions on, and the live transcript running (the admin's switches). */
async function offered() {
    if (!captionsOn()) return false;
    try {
        if (!await require('./timeline-job').timelineEnabled()) return false;
        const ai = require('./ai-analysis');
        return !ai.transcriptionEnabled || !!await ai.transcriptionEnabled();
    } catch { return false; }
}

/**
 * One decoded segment of a live stream (timeline-job.js _processSegment): its lines go to the viewers and the
 * restreams when the slot's Captions is on. `segmentSec` is the segment's length, `language` the one it was decoded
 * in. Returns { sent, late } (how many lines went, how many were too late), never throws.
 */
async function fromSegment(stream, seg, tx, { language = 'en', segmentSec = 10 } = {}) {
    const none = { sent: 0, late: 0 };
    try {
        if (!captionsOn() || !stream || stream.user_id == null || !seg || seg.finish) return none;
        if (!tx || !tx.ok || !Array.isArray(tx.segments) || !tx.segments.length) return none;
        // When the segment's sound ended, by the capture's clock; without it the audio may be a previous run's.
        const endedAt = Number(seg.endedAtMs);
        if (!Number.isSafeInteger(endedAt) || endedAt <= 0) return none;
        const id = Number(stream.id);
        const row = await slotOf(id);
        if (!row || Number(row.is_live) !== 1 || row.encoder_captions !== true || Number(row.user_id) !== Number(stream.user_id)) return none;
        if (hasStudio(id)) return none;   // a studio sends its own captions (caption-sessions.js)
        const segEnd = (Number(seg.offsetSec) || 0) + segmentSec;   // stream seconds at endedAt
        const lang = verifiedLang(tx.language) || verifiedLang(language);
        const late = lateMs(segmentSec);
        const out = { sent: 0, late: 0 };
        for (const g of tx.segments.slice(0, MAX_LINES)) {
            const start = Number(g && g.start), end = Math.max(start, Number(g && g.end) || start);
            if (!Number.isFinite(start)) continue;
            const saidAt = Math.round(endedAt - (segEnd - start) * 1000);
            if (now() - (endedAt - (segEnd - end) * 1000) > late) { out.late++; continue; }
            const cue = sanitizeCue({ text: g.text, engine: 'server', t0_ms: start * 1000, t1_ms: end * 1000, ...(lang ? { lang } : {}) });
            if (!cue) continue;
            relay(id, cue, { owner: Number(stream.user_id), saidAtMs: saidAt });
            out.sent++;
        }
        return out;
    } catch { return none; }
}

/** The switch went off: lines still waiting for a restream of that slot's live stream are dropped now. */
async function switchedOff(managedStreamId) {
    try {
        const rows = await require('../db/database').all('SELECT id FROM streams WHERE managed_stream_id = ? AND is_live = 1', [managedStreamId]);
        for (const r of rows || []) {
            const id = Number(r.id);
            // Its captions sockets close now, studio or not: they are the players of an encoder's stream.
            if (hooks && hooks.closeSockets) hooks.closeSockets(id); else bs().closeCaptionSockets(id);
            if (hasStudio(id)) continue;   // the studio's own captions go on
            if (hooks && hooks.stop) hooks.stop(id); else require('../openre/captions-out').stop(id);
        }
    } catch { /* the next line checks the switch anyway */ }
}

function _hooks(h) { hooks = h || null; _slowUntil.clear(); }

module.exports = { fromSegment, offered, switchedOff, captionedStreamIds, streamCaptioned, markShown, segmentSecFor, noteDecode, lateMs,
    LATE_MS, SLOW_SHARE, SLOW_HOLD_MS, _hooks };
