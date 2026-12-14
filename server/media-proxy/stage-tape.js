/**
 * OpenVibe.Live — a VOD's stage on tape (Maticus, 12-04: "stage games are missing from VODs").
 *
 * A channel bound to an OpenVibe.Bot robot can have a game over its stream (the robot's stage). Bot keeps what everyone
 * saw on tape (OpenVibe.Bot server/stage/tape.js), and OpenVibe.Video's watch page frames Bot's player over the
 * recording. Live owns the binding and the stream's times, so it names the tape and how the video's seconds map to
 * the time it was live; Bot decides whether there is anything on tape then (the owner may have turned it off).
 *
 *   stageTape(vod, stream) → null | { url, segments: [{ from, to, at }] }
 *     from, to: seconds into the video; at: the epoch ms the video showed at `from`.
 */
'use strict';

const db = require('../db/database');
const embed = require('../bot/embed');
const history = require('../streaming/stream-history');

/** The video's stretches in live time: each joined part, or the one part (or whole stream) this video is. */
function segmentsOf(vod, startMs) {
    if (!Number.isFinite(startMs)) return [];
    const rec = vod && vod.recording;
    if (rec && rec.joined && Number(rec.vod_id) === Number(vod.id) && Array.isArray(rec.parts)) {
        return rec.parts.filter((p) => p.stream_offset_sec != null && Number.isFinite(Number(p.start_sec)))
            .map((p) => ({ from: Number(p.start_sec), to: Number(p.start_sec) + Number(p.duration_sec || 0), at: Math.round(startMs + Number(p.stream_offset_sec) * 1000) }));
    }
    const offset = Number(vod && vod.stream_offset_sec) || 0;
    const length = Number(vod && (vod.part_duration_seconds || vod.duration_seconds));
    return [{ from: 0, to: Number.isFinite(length) && length > 0 ? length : null, at: Math.round(startMs + offset * 1000) }];
}

/** The recorded stream's slot (its bot_attach), or null. */
async function slotOf(stream) {
    const id = stream && (stream.managed_stream_id != null ? stream.managed_stream_id
        : (await db.get('SELECT managed_stream_id FROM streams WHERE id = ?', [stream.id]).catch(() => null) || {}).managed_stream_id);
    if (id == null) return null;
    return await db.get('SELECT bot_attach FROM managed_streams WHERE id = ?', [id]);
}

async function stageTape(vod, stream) {
    if (!embed.enabled() || !vod || vod.user_id == null || !stream) return null;
    const channel = await db.getChannelByUserId(vod.user_id).catch(() => null);
    // The robot the recorded stream's slot showed (12-13, the owner: Shrimp Quest's game was "not showing on VODs"): a slot
    // may show its own robot (managed_streams.bot_attach, server/bot/slot-robots.js), and the channel's robot then has
    // nothing on tape for that stream. No slot, or a slot that follows the channel: the channel's robot, as before.
    const slot = await slotOf(stream).catch(() => null);
    const robotId = embed.robotFor(channel, slot);
    if (!robotId) return null;
    const segments = segmentsOf(vod, history.epochMs(stream.started_at));
    if (!segments.length) return null;
    return { url: `${embed.botOrigin()}/stage/tape/${encodeURIComponent(robotId)}`, segments };
}

module.exports = { stageTape, segmentsOf };
