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
 * A line said more than LATE_MS ago is dropped, never shown late: a transcript that falls behind costs lines, not delay.
 * Silence and a muted encoder send nothing (the decoder hears no voice). All of it is behind LIVE_CAPTIONS=1
 * (config.captions.enabled). The words are never logged.
 */
const { sanitizeCue, verifiedLang } = require('./caption-sessions');

const LATE_MS = 30000;          // a line this old when its decode ends is dropped
const MAX_LINES = 20;           // lines of one segment at most (a 10 s segment has a handful)

let hooks = null;               // tests: { now, slotOf, relay, studio, stop }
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
        const out = { sent: 0, late: 0 };
        for (const g of tx.segments.slice(0, MAX_LINES)) {
            const start = Number(g && g.start), end = Math.max(start, Number(g && g.end) || start);
            if (!Number.isFinite(start)) continue;
            const saidAt = Math.round(endedAt - (segEnd - start) * 1000);
            if (now() - (endedAt - (segEnd - end) * 1000) > LATE_MS) { out.late++; continue; }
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
            if (hasStudio(id)) continue;   // the studio's own captions go on
            if (hooks && hooks.stop) hooks.stop(id); else require('../openre/captions-out').stop(id);
        }
    } catch { /* the next line checks the switch anyway */ }
}

function _hooks(h) { hooks = h || null; }

module.exports = { fromSegment, offered, switchedOff, LATE_MS, _hooks };
