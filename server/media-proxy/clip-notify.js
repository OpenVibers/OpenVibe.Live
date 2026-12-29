/**
 * clip-notify.js — announce newly-created clips in the source channel's chat.
 *
 * Clips live in OpenVibe.Media now; the announce *state* (clip_notified /
 * clip_notify_at) is Live-owned in clip_ai_state. Media's clip.ready webhook
 * schedules the announce with a grace period (so the creator can title the
 * clip); this sweeper fires the chat message once per clip. Titling a clip
 * within the grace window bumps clip_notify_at so it fires on the next tick.
 * Per-slot opt-out: managed_streams.slot_clip_notify_enabled.
 *
 * Not said: a clip of an unlisted slot (unlisted.js: no line in chat), or one that is not public for everyone
 * (lookups.isPublic, the rule of every public list: its share audience as well as its visibility, so one shared with
 * named people only or made unlisted is not said). Both are asked here, not only when the line is scheduled
 * (outcomes.js clip.ready): the slot can be made unlisted or the clip private during the grace and the title wait, and
 * both are asked again right before each attempt Chat's delivery makes (its retries run for minutes). A read of the
 * slot that fails counts as unlisted, a clip that cannot be read now as not public: that attempt sends nothing.
 */
'use strict';
const db = require('../db/database');
const media = require('../media-client');
const { isPublic } = require('./lookups');

const GRACE_SECONDS = 60;
const SWEEP_INTERVAL_MS = 15000;
// A clip nobody named waits up to this long after it was made for its AI title (server/ai/clip-title.js), so the line
// says what happened instead of "Untitled Clip".
const TITLE_WAIT_SECONDS = 180;

async function scheduleClipNotify(clipId) {
    try { await db.scheduleClipNotifyState(clipId, GRACE_SECONDS); }
    catch (e) { console.warn('[ClipNotify] schedule failed:', e.message); }
}

async function bumpClipNotifyNow(clipId) {
    try { await db.bumpClipNotifyNowState(clipId); } catch { /* best-effort */ }
}

/** true / false, or null when the read failed (then nothing is said this time). */
async function _unlisted(streamId) {
    try { return Boolean(await db.isStreamUnlisted(streamId)); } catch { return null; }
}

/** Right before each attempt Chat's delivery makes: the slot still listed, the clip still public. Throws to withdraw. */
function _stillShown(clipId, streamId) {
    return async (body) => {
        if (await _unlisted(streamId) !== false) throw new Error('the slot is unlisted now, or its read failed');
        let fresh = null;
        try { fresh = await media.getClip(clipId); } catch { /* counts as not public */ }
        if (!isPublic(fresh)) throw new Error('the clip is not public now, or its read failed');
        return body;
    };
}

/** Media's answer for a clip it does not have (OpenVibe.Media server/vod/clips-routes.js _getClipScoped): 404 'Clip not found'. */
function _clipGone(err) {
    return !!err && err.name === 'MediaApiError' && err.status === 404 && !!err.body && err.body.error === 'Clip not found';
}

async function _sendOne(clipId) {
    let clip = null;
    try { clip = await media.getClip(clipId); } catch (err) {
        // Deleted outside Live (openvibe.video, Media's own tools) during the grace: Media sends no delete event, so the
        // clip is marked said and Live's rows about it go, as the AI backfill does on a 404. Only Media's own answer for
        // a missing clip counts: any other 404 (its tenant lookup failing says 'Unknown app' for every clip) and any
        // other failure keep the clip, asked again next sweep.
        if (_clipGone(err)) {
            try { await db.markClipNotifiedState(clipId); } catch { /* the drop below takes the row too */ }
            await require('./purge').afterDelete('clip', clipId).catch(() => {});
        }
        return;
    }
    if (!clip) return; // keep pending; asked again next sweep

    const streamId = clip.stream_id || null;
    if (streamId) {
        const unlisted = await _unlisted(streamId);
        if (unlisted === null) return;   // the read failed: nothing said now, asked again next sweep
        if (unlisted) { await db.markClipNotifiedState(clipId); return; }
    }
    const srcStream = streamId ? await db.getStreamById(streamId) : null;
    // Only announce clips of a CURRENTLY-LIVE stream — that's when there's an audience. Decided before waiting for the
    // cut, so a clip that never becomes ready (a trim whose cut failed for good) stops being asked about once its
    // stream ends.
    if (!srcStream || !srcStream.is_live) { await db.markClipNotifiedState(clipId); return; }
    // Still being cut (a trim from the clip editor makes the clip processing until its new cut is in): wait for it, so
    // the line carries the trimmed clip's length and thumbnail.
    if (clip.status && !['ready', 'done', 'ok'].includes(String(clip.status))) return;
    if (!isPublic(clip)) { await db.markClipNotifiedState(clipId); return; }
    if (srcStream.managed_stream_id) {
        try {
            const ms = await db.get('SELECT slot_clip_notify_enabled FROM managed_streams WHERE id = ?', [srcStream.managed_stream_id]);
            if (ms && Number(ms.slot_clip_notify_enabled) === 0) { await db.markClipNotifiedState(clipId); return; }
        } catch { /* fall through and notify */ }
    }

    if (await _waitForTitle(clip, srcStream)) return;

    const ownerId = srcStream.user_id;
    const creator = clip.user_id ? await db.getUserById(clip.user_id) : null;
    const creatorName = (creator && (creator.display_name || creator.username)) || 'Someone';
    const title = clip.title || 'Untitled Clip';
    const meta = {
        clip_id: clip.id, title,
        thumbnail_url: media.publicUrl(clip.thumbnail_url) || null,
        duration: clip.duration_seconds || clip.duration || null,
        creator: creatorName,
        creator_avatar: (creator && creator.avatar_url) || null,
        creator_color: (creator && creator.profile_color) || null,
        auto: !!clip.auto_generated,
    };
    const line = {
        stream_id: streamId,
        channel_user_id: ownerId,
        user_id: null,
        username: creatorName,
        message: `clipped: ${title}`,
        message_type: 'clip',
        metadata: meta,
    };
    try {
        const delivery = require('../chat/chat-delivery');
        // Chat persists and shows the line (one key per clip, so a re-announce cannot post twice). The title wait and
        // the reads above take time, and Chat's retries minutes: each attempt, the first too, asks the slot and the clip
        // again right before it leaves (_stillShown); a withdrawn one is marked below and never said.
        await delivery.message({ ...line, key: `clip:${clipId}` }, { prepare: _stillShown(clipId, streamId) });
    } catch (e) {
        console.warn('[ClipNotify] send failed:', e.message);
    }
    await db.markClipNotifiedState(clipId);
}

async function _waitForTitle(clip, srcStream, now = Date.now()) {
    const titles = require('../ai/clip-title');
    if (!titles.isPlaceholder(clip.title, [srcStream && srcStream.title])) return false;
    const made = Date.parse(String(clip.created_at || '').replace(' ', 'T').replace(/(T\d\d:\d\d:\d\d(\.\d+)?)$/, '$1Z'));
    if (!Number.isFinite(made) || now - made > TITLE_WAIT_SECONDS * 1000) return false;
    const state = await db.getClipAiState(clip.id).catch(() => null);
    if (state && state.title_status) return false;   // decided: titled (Media's title is fresh above), kept or failed
    try { return await require('../ai/ai-analysis').isEnabled(); } catch { return false; }
}

let _sweepTimer = null;
// Clips whose announce is currently being sent. A slow Media getClip() once let
// six 15s sweep ticks stack up on the same clip and announce it six times when
// Media finally answered — a clip stays claimed here until its send resolves.
const _inFlight = new Set();
function startClipNotifySweeper() {
    if (_sweepTimer) return;
    _sweepTimer = setInterval(async () => {
        try {
            const due = await db.getDueClipNotifies(20) || [];
            for (const row of due) {
                if (_inFlight.has(row.clip_id)) continue;
                _inFlight.add(row.clip_id);
                _sendOne(row.clip_id).catch(() => {}).finally(() => _inFlight.delete(row.clip_id));
            }
        } catch (e) { console.warn('[ClipNotify] sweep error:', e.message); }
    }, SWEEP_INTERVAL_MS);
    if (_sweepTimer.unref) _sweepTimer.unref();
    console.log('[ClipNotify] sweeper started (Media-backed clips)');
}

module.exports = { scheduleClipNotify, bumpClipNotifyNow, startClipNotifySweeper, _sendOne, _waitForTitle, TITLE_WAIT_SECONDS };
