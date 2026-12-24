'use strict';
/**
 * Is sound really reaching RobotStreamer? (the owner, 11-30: silence or failed destination audio must not be called
 * healthy just because the video works.)
 *
 * The passthrough relay used to report `has_audio`, decided once when a run started: "an audio track exists". A
 * source whose microphone went quiet, an audio leg that stopped arriving, or packets RobotStreamer's peer refused all
 * still read as a healthy live robot. This watch follows the audio leg of one run, packet by packet, and says which of
 * these it is:
 *
 *   none      no audio track on this run (a video-only source)
 *   waiting   the run just started; no verdict yet
 *   flowing   packets reach RobotStreamer (and, when the source sends levels, some of them are louder than silence)
 *   silent    packets reach RobotStreamer, but every level for SILENT_MS has been silence (muted or dead microphone)
 *   stalled   no audio has arrived from the source for STALL_MS
 *   failing   audio arrives from the source, but none of it was sent on to RobotStreamer for STALL_MS
 *
 * Levels come from the RTP audio-level header extension (RFC 6464: 0 is loudest, 127 is digital silence, in -dBov).
 * When the source does not send it, the level is unknown and the watch never claims silence or sound it cannot see.
 * Plain module: no I/O, no timers; every call takes the time, so a test moves the clock.
 */

const STALL_MS = 5000;          // ~250 Opus packets missing: the leg has stopped, not hiccuped
const SILENT_MS = 30000;        // half a minute with nothing louder than SOUND_DBOV
const SOUND_DBOV = 70;          // a level of -70 dBov or louder counts as sound (a quiet room sits around -60)
const LEVEL_URI = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';

/** The audio-level extension id in a consumer's negotiated header extensions, or null when it carries none. */
function levelExtId(headerExtensions) {
    const e = (headerExtensions || []).find((x) => x && x.uri === LEVEL_URI);
    return e && Number.isInteger(e.id) ? e.id : null;
}

/** The level (0 loudest … 127 silence) of one packet's header, or null when it has none. */
function levelOf(header, extId) {
    if (extId == null || !header || !Array.isArray(header.extensions)) return null;
    const e = header.extensions.find((x) => x && x.id === extId);
    if (!e || !e.payload || e.payload.length < 1) return null;
    return e.payload[0] & 0x7f;
}

function createAudioWatch(hasTrack, now = Date.now()) {
    return { hasTrack: !!hasTrack, refused: false, startedAt: now, lastInAt: 0, lastOutAt: 0, lastSoundAt: 0, firstLevelAt: 0, errors: 0 };
}

/** A packet arrived from the source. */
function noteIn(w, now) { w.lastInAt = now; }

/** A packet was handed to RobotStreamer's peer; `level` is levelOf() (null: unknown). */
function noteOut(w, now, level) {
    w.lastOutAt = now;
    // A packet without a level (the source switched to one that sends no audio-level extension, such as OBS after a
    // browser): the level is unknown again, so the silence count from the earlier packets must not go on.
    if (level == null) { w.firstLevelAt = 0; w.lastSoundAt = 0; return; }
    if (!w.firstLevelAt) w.firstLevelAt = now;
    if (level <= SOUND_DBOV) w.lastSoundAt = now;
}

/** Sending a packet to RobotStreamer threw. */
function noteError(w) { w.errors++; }

const NOTES = {
    silent: (s) => `RobotStreamer gets only silence (${s}s). Check your microphone.`,
    stalled: (s) => `No sound from your source for ${s}s.`,
    failing: (s) => `Sound isn't reaching RobotStreamer (${s}s).`,
};

/**
 * The audio verdict for the dashboard: { state, ok, quiet_ms, level_known, note? }. `ok` is false only for silent,
 * stalled and failing; `note` is the one plain line to show then. Null when there is no watch (a run that has not
 * started its peer yet, or a server from before this change).
 */
function audioState(w, now = Date.now()) {
    if (!w) return null;
    const levelKnown = !!w.firstLevelAt;
    const out = (state, sinceAt) => {
        const quiet = sinceAt ? Math.max(0, now - sinceAt) : 0;
        const r = { state, ok: !NOTES[state], quiet_ms: quiet, level_known: levelKnown };
        if (NOTES[state]) r.note = NOTES[state](Math.max(1, Math.round(quiet / 1000)));
        return r;
    };
    if (!w.hasTrack) return out('none', 0);
    if (w.refused) return out('failing', w.startedAt);   // RobotStreamer took no audio producer for this run
    const sentRecently = w.lastOutAt && now - w.lastOutAt < STALL_MS;
    const cameRecently = w.lastInAt && now - w.lastInAt < STALL_MS;
    if (!sentRecently) {
        if (!w.lastInAt && !w.lastOutAt && now - w.startedAt < STALL_MS) return out('waiting', 0);
        if (cameRecently) return out('failing', w.lastOutAt || w.startedAt);
        return out('stalled', w.lastInAt || w.startedAt);
    }
    if (levelKnown) {
        const soundSince = w.lastSoundAt || w.firstLevelAt;
        if (now - soundSince >= SILENT_MS) return out('silent', soundSince);
    }
    return out('flowing', 0);
}

module.exports = { createAudioWatch, noteIn, noteOut, noteError, audioState, levelExtId, levelOf, STALL_MS, SILENT_MS, SOUND_DBOV };
