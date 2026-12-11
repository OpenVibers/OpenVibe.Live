'use strict';
/**
 * Is a live stream's sound reaching OpenVibe? (12-11: AlaBen's WHIP stream ran 22 minutes in digital silence, −91 dB
 * from its first second to its last, and nobody was told: not the streamer, not the viewers; MakaZS's last two RTMP
 * streams too.) Both ways in carried the track: the silence came from the streamer's setup (OBS with no audio source on
 * its output), which only the streamer can fix, so they have to hear about it while they are live.
 *
 * The speech capture's 10 s segments (server/ai/stream-audio.js, 16 kHz mono WAV after loudness normalisation, so a
 * quiet room is lifted and only true silence stays at zero) are measured as the timeline job takes them: the peak of the
 * 16-bit samples, in dBFS. A stream under SILENT_DB for a minute is silent:
 *   - its streamer gets one notification ("Your stream has no sound"), again only after sound came back and went;
 *   - GET /api/streams/:id/health and the player's Stream stats say "No sound from the streamer".
 * State lives in this process and is forgotten an hour after a stream's last segment; nothing runs on a timer.
 */
const fs = require('fs');

const SILENT_DB = -60;
const ALERT_AFTER_MS = 60 * 1000;
const FORGET_MS = 60 * 60 * 1000;
const state = new Map();   // stream id → { peakDb, at, silentSince, lastSoundAt, alerted, user_id }

/** The loudest sample of a 16-bit PCM WAV, in dBFS (−96 for digital silence); null when it is not one. */
function peakDbOfWav(file) {
    let buf;
    try { buf = fs.readFileSync(file); } catch { return null; }
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12; let bits = 16; let start = -1; let len = 0;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        if (id === 'fmt ' && off + 24 <= buf.length) bits = buf.readUInt16LE(off + 22);
        if (id === 'data') {
            start = off + 8;
            // A WAV ffmpeg is still streaming may say 0 or 0xFFFFFFFF: the rest of the file is the data then.
            len = size && start + size <= buf.length ? size : buf.length - start;
            break;
        }
        off += 8 + size + (size % 2);
    }
    if (start < 0 || bits !== 16) return null;
    let peak = 0;
    const end = start + len - 1;
    for (let i = start; i < end; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > peak) peak = v;
    }
    return peak === 0 ? -96 : Math.round(20 * Math.log10(peak / 32768) * 10) / 10;
}

function forgetOld(now) {
    for (const [id, s] of state) if (now - s.at > FORGET_MS) state.delete(id);
}

/**
 * One measured segment of a live stream. `at` is when the segment's audio ended (the job runs behind live).
 * Returns the stream's state after it; tells the streamer once when it has been silent for a minute.
 */
function note(stream, peakDb, at = Date.now(), { notify = null } = {}) {
    if (!stream || stream.id == null || peakDb == null) return null;
    forgetOld(at);
    const s = state.get(stream.id) || { peakDb: null, at, silentSince: null, lastSoundAt: null, alerted: false, user_id: stream.user_id };
    s.peakDb = peakDb; s.at = at;
    if (peakDb <= SILENT_DB) {
        if (s.silentSince == null) s.silentSince = at;
    } else {
        s.silentSince = null; s.lastSoundAt = at; s.alerted = false;
    }
    state.set(stream.id, s);
    if (s.silentSince != null && !s.alerted && at - s.silentSince >= ALERT_AFTER_MS) {
        s.alerted = true;
        console.log(`[AudioHealth] stream ${stream.id}: no sound for ${Math.round((at - s.silentSince) / 1000)} s (peak ${peakDb} dBFS), the streamer is told`);
        const push = notify || ((p) => require('../utils/notify').pushNotification(p));
        try {
            push({
                user_id: stream.user_id, type: 'STREAM_SUMMARY', category: 'stream', title: 'Your stream has no sound',
                message: 'OpenVibe has heard only silence from your stream for a minute. In OBS, check that a microphone or desktop audio source is on and its meter moves (Settings → Audio, and the Audio Mixer); in the browser studio, check that the microphone is not muted.',
                url: 'https://openvibe.live/broadcast',
            });
        } catch { /* a notification never stops the timeline */ }
    }
    return s;
}

/** Measure a spooled segment and note it (the timeline job calls this before transcribing). */
function noteSegment(stream, seg, opts) {
    const peak = peakDbOfWav(seg && seg.path);
    if (peak == null) return null;
    return note(stream, peak, (seg && seg.endedAtMs) || Date.now(), opts);
}

/** What viewers and the streamer see: sound, silent (for how long) or unknown (not measured yet or not measured here). */
function stateOf(streamId, now = Date.now()) {
    const s = state.get(Number(streamId)) || state.get(streamId);
    if (!s) return { state: 'unknown' };
    const out = { state: s.silentSince != null ? 'silent' : 'sound', peak_db: s.peakDb, checked_at: new Date(s.at).toISOString() };
    if (s.silentSince != null) out.silent_for_s = Math.max(0, Math.round((Math.max(now, s.at) - s.silentSince) / 1000));
    if (s.lastSoundAt) out.last_sound_at = new Date(s.lastSoundAt).toISOString();
    return out;
}

module.exports = { peakDbOfWav, note, noteSegment, stateOf, SILENT_DB, ALERT_AFTER_MS, _reset: () => state.clear() };
