'use strict';
/**
 * Why OBS's picture was refused: one plain sentence for the streamer, with the way to fix it, where they look (Go live's
 * state line for the slot, the studio's connection card, the dashboard). Kept for that slot for 10 minutes, gone as
 * soon as a stream of the slot runs. Only the slot's owner reads it (GET /api/streams/obs-refused, the studio's
 * rtmp-status): never in a public answer or an event others read. Kept in memory: after a restart of Live the next
 * refusal brings it back (OBS reconnects by itself, and OpenRestream says it again once a minute).
 *
 * The video Live takes (TAKES, the rtmp-key answer's `video`, OpenRestream docs/rtmp-door.md) is what works from the
 * encoder to a viewer: node-media-server 2.7.4 passes HEVC and AV1 on as FLV codec 12 and 13, which flv.js 1.6.2 (the
 * player, and the shared player's picture) does not play: every viewer would see nothing. (The recorder's ffmpeg reads
 * HEVC from version 8 on, not 6.1.) Only H.264 is taken (test/obs-refused.test.js shows each with a real file).
 *
 *   note(ref, { reason, video, words? }, owner)  keep a refusal for a stream_ref (words: OpenRestream's, else Live's)
 *   refuse(key|entry, video)                      Live's own RTMP server: the same for video it cannot pass on
 *   forAccount(userId)                            the owner's refusals → [{ managed_stream_id, title, words }]
 *   waitsForVideo(ref)                            its video was refused in the last day: a publish waits for its first
 *   clear(ref)                                    a stream of that slot runs
 */
const db = require('../db/database');

const TAKES = Object.freeze(['avc']);
const KEEP_MS = 10 * 60 * 1000;
const WAIT_MS = 24 * 60 * 60 * 1000;   // how long a refused video makes the next publish on that key wait for its first
const MAX_WORDS = 400;
const REASONS = new Set(['video_not_taken', 'no_picture']);
const VIDEOS = new Set(['avc', 'hevc', 'av1', 'vp9', 'other']);
const NAMES = { hevc: 'HEVC (H.265) video', av1: 'AV1 video', vp9: 'VP9 video' };
const FIX = 'In OBS, pick an H.264 encoder: Settings, Output, Video Encoder (x264, or an H.264 one of your graphics card).';

const notes = new Map();   // stream_ref → { userId, slotId, title, reason, video, words, at }
const refusedAt = new Map();   // stream_ref → when its video was last refused

/** Live's own sentence for a reason it knows. */
function wordsFor(reason, video) {
    if (reason === 'no_picture') {
        return 'OpenVibe.Live got no picture from your app in its first 15 seconds. In OBS, add a video source to your scene and set Settings, Output, Keyframe Interval to 2 s.';
    }
    return `OpenVibe.Live cannot take ${NAMES[video] || 'this kind of video'} yet. ${FIX}`;
}

/** Plain text on one line: no control characters, spaces folded. null when empty or longer than 400 characters. */
function plain(words) {
    if (typeof words !== 'string') return null;
    const s = words.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    return s && [...s].length <= MAX_WORDS ? s : null;
}

/** The slot or account a stream_ref names (rtmp-door.js refOf). */
async function ownerOf(ref) {
    const m = /^live:(managed_stream|user):(\d{1,12})$/.exec(String(ref || ''));
    if (!m) return null;
    if (m[1] === 'user') {
        const u = await db.getUserById(Number(m[2]));
        return u ? { userId: Number(u.id), slotId: null, title: null } : null;
    }
    const ms = await db.getManagedStreamById(Number(m[2]));
    return ms ? { userId: Number(ms.user_id), slotId: Number(ms.id), title: ms.title || null } : null;
}

/** → 'kept' | 'bad' (the body is not one) | 'unknown' (no such slot or account). */
async function note(ref, { reason, video = null, words } = {}) {
    if (!REASONS.has(reason) || (reason === 'video_not_taken' && !VIDEOS.has(video))) return 'bad';
    const said = words == null ? null : plain(words);
    if (words != null && !said) return 'bad';
    const owner = await ownerOf(ref);
    if (!owner) return 'unknown';
    notes.set(ref, { ...owner, reason, video: reason === 'no_picture' ? null : video, words: said || wordsFor(reason, video), at: Date.now() });
    if (reason === 'video_not_taken') refusedAt.set(ref, Date.now());
    return 'kept';
}

/** Live's own RTMP server refused a publish for its video: the door's entry, or the key OBS sent. */
async function refuse(from, video) {
    const door = require('./rtmp-door');
    let ref = from && typeof from === 'object' ? door.refOf(from) : null;
    if (!ref) {
        const found = await door.owner(String(from));
        if (!found) return 'unknown';
        ref = found.slot ? `live:managed_stream:${found.slot.id}` : `live:user:${found.person.id}`;
    }
    return note(ref, { reason: 'video_not_taken', video: VIDEOS.has(video) ? video : 'other' });
}

const clear = (ref) => { notes.delete(ref); refusedAt.delete(ref); };
const waitsForVideo = (ref) => refusedAt.has(ref) && Date.now() - refusedAt.get(ref) < WAIT_MS;

async function forAccount(userId) {
    const now = Date.now();
    const mine = [];
    for (const [ref, n] of notes) {
        if (now - n.at > KEEP_MS) notes.delete(ref);
        else if (n.userId === Number(userId)) mine.push([ref, n]);
    }
    if (!mine.length) return [];
    // A browser or WHIP stream of the slot that has sent its first media runs too (an RTMP one clears it when it starts).
    const running = (await db.getLiveStreamsByUserId(userId)).filter((s) => s.protocol !== 'rtmp' && s.media_seen_at);
    const out = [];
    for (const [ref, n] of mine) {
        if (running.some((s) => (s.managed_stream_id == null ? null : Number(s.managed_stream_id)) === n.slotId)) { clear(ref); continue; }
        out.push({ managed_stream_id: n.slotId, title: n.title, words: n.words });
    }
    return out;
}

module.exports = { TAKES, KEEP_MS, MAX_WORDS, wordsFor, plain, note, refuse, clear, waitsForVideo, forAccount };
