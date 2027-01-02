/**
 * OpenVibe.Live — /api/vods proxy (OpenVibe.Media backed)
 *
 * Thin proxy that preserves the public API paths the SPA already calls and
 * forwards to OpenVibe.Media (Media API v1). Metadata is proxied as JSON; big
 * media file payloads 302-redirect to MEDIA_PUBLIC_URL. Auth/ownership checks
 * stay here (Live is the authority for its own users): reads use the app's
 * authority and ./access decides who may see a private VOD.
 */
'use strict';
const { takeViews, splitCounts, viewTotal } = require('./views-shape');
const express = require('express');
const multer = require('multer');
const db = require('../db/database');
const chatReads = require('../chat/chat-reads');
const media = require('../media-client');
const recorder = require('../streaming/recorder');
// The EBML magic every WebM file starts with: a MediaRecorder's first slice has it, the later ones do not.
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
/** May this chunk open a new VOD? null when it may, else the 409 answer: the stream ended, or the chunk is not a file start. */
function chunkOpensVod(stream, buffer) {
    if (stream && stream.ended_at) return { error: 'This stream has ended', status: 'stream-ended' };
    if (!Buffer.isBuffer(buffer) || !buffer.subarray(0, 4).equals(WEBM_MAGIC)) return { error: 'A new recording must start with the WebM header', status: 'needs-header' };
    return null;
}
const { requireAuth, optionalAuth } = require('../auth/auth');
const permissions = require('../auth/permissions');
const access = require('./access');
const { isPublic } = require('./lookups');
const { inVodTime, resolveMapping, streamBounds } = require('./vod-time');
const { captionLang, speechRowLang, trackLang } = require('../ai/caption-lang');
const { mediaPlanOf, verifiedSourceRevision } = require('./source-revision');
const purge = require('./purge');
const { commentCount } = require('./comments');
const contentLabels = require('../labels');
const cache = require('openvibe-shared/cache-policy');

const router = express.Router();

const MAX_UPLOAD_MB = parseInt(process.env.MAX_VOD_SIZE_MB || '2048', 10);
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 } });
// A browser clip is a 30-second buffer (stream-player.js CLIP_BUFFER_SECONDS): 128 MB is far above it, where 2 GB in this
// process's memory was one request away from stopping Live (12-11).
const clipUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 128 * 1024 * 1024, files: 1 } });
const { pieceStorage } = require('./piece-storage');

// ── In-memory anti-abuse state for clip creation (was DB-backed pre-split) ──
const CLIP_USER_COOLDOWN_MS = 10000;
const CLIP_IP_COOLDOWN_MS = 5000;
const CLIP_LIVE_USER_COOLDOWN_MS = 2500;
const CLIP_LIVE_IP_COOLDOWN_MS = 1200;
const CLIP_MAX_PER_USER_PER_HOUR = 20;
const CLIP_MIN_ACCOUNT_AGE_MS = 60000;
const recentClipAttempts = new Map();   // key → last-ms
const hourlyClipLog = new Map();        // userId → [ms, ...]

function requesterIp(req) {
    return req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
}
function throttled(req, isLive) {
    const now = Date.now();
    const userCd = isLive ? CLIP_LIVE_USER_COOLDOWN_MS : CLIP_USER_COOLDOWN_MS;
    const ipCd = isLive ? CLIP_LIVE_IP_COOLDOWN_MS : CLIP_IP_COOLDOWN_MS;
    const uKey = req.user?.id ? `u:${req.user.id}` : null;
    const iKey = `i:${requesterIp(req)}`;
    if ((uKey && now - (recentClipAttempts.get(uKey) || 0) < userCd) || now - (recentClipAttempts.get(iKey) || 0) < ipCd) return true;
    if (uKey) recentClipAttempts.set(uKey, now);
    recentClipAttempts.set(iKey, now);
    if (recentClipAttempts.size > 5000) recentClipAttempts.clear();
    return false;
}
function overHourlyLimit(userId) {
    const now = Date.now();
    const log = (hourlyClipLog.get(userId) || []).filter(t => now - t < 3600_000);
    hourlyClipLog.set(userId, log);
    return log.length >= CLIP_MAX_PER_USER_PER_HOUR;
}
function noteClip(userId) {
    const log = hourlyClipLog.get(userId) || [];
    log.push(Date.now());
    hourlyClipLog.set(userId, log);
}
function accountTooNew(user) {
    if (!user?.created_at) return true;
    const created = new Date(user.created_at + (String(user.created_at).includes('Z') ? '' : 'Z'));
    return (Date.now() - created.getTime()) < CLIP_MIN_ACCOUNT_AGE_MS;
}
function sanitizeClipTitle(title) {
    if (!title || typeof title !== 'string') return '';
    return title.replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, '').trim().slice(0, 200);
}
function defaultClipTitle(sanitized, sourceTitle) {
    if (sanitized) return sanitized;
    const src = (sourceTitle || '').toString().replace(/<[^>]*>/g, '').trim();
    return (src ? `Clip: ${src}` : 'Untitled Clip').slice(0, 200);
}

/** The answer for a missing VOD — also what anyone who may not see a private one gets. */
function vodNotFound(res) {
    return res.status(404).json({ error: 'VOD not found' });
}

/**
 * Is this stream an agent stream its owner keeps to themselves (private or unlisted) and this caller is not that owner?
 * Only the owner clips such a stream: a clip is kept by its maker at any visibility (access.ownerIds), so it would
 * outlast a share or a link that is taken back. A slot marked agent without its agent row counts as not public. A
 * failed read throws, so the clip is refused, never made.
 */
async function agentStreamClosedTo(user, stream) {
    if (!stream || !stream.managed_stream_id) return false;
    const slot = await db.get(
        'SELECT ms.kind, ms.user_id, a.visibility FROM managed_streams ms LEFT JOIN agent_streams a ON a.managed_stream_id = ms.id WHERE ms.id = ?',
        [stream.managed_stream_id]);
    if (!slot || slot.kind !== 'agent' || slot.visibility === 'public') return false;
    return !user || Number(slot.user_id) !== Number(user.id);
}

/**
 * Load a VOD with the app's authority and apply Live's visibility rule (./access). Resolves to
 * the row, or null after answering: 404 for missing or hidden, 502 when Media is unreachable.
 * `watch`: a read that plays the recording (the page, its tracks, its steps), where the people a private agent stream
 * is shared with may watch its recording too (access.canWatchVod); res.locals.vodViaShare then says they came in so.
 */
async function loadVisibleVod(req, res, id, readOpts, { watch = false } = {}) {
    if (!/^\d+$/.test(String(id))) { vodNotFound(res); return null; }
    let vod;
    try { vod = await media.getVod(id, readOpts); } catch (err) {
        if (err && err.name === 'MediaApiError' && err.status === 404) vodNotFound(res);
        else mediaErr(res, err, 'Failed to get VOD');
        return null;
    }
    const door = vod && (watch ? await access.canWatchVod(req.user, vod) : await access.canView(req.user, vod));
    if (!door) { vodNotFound(res); return null; }
    res.locals.vodViaShare = door === 'share';
    return vod;
}

/**
 * A viewer let in by a private agent stream's share gets the recording's bytes signed (Media's plain /v/:id is the
 * missing answer for a private VOD to anyone but its owner), once the share is asked again: it may have been taken back
 * while the page was put together. → true when answered (404, or 502 "try again" when Media signed nothing).
 * Only that 15-minute file: Media signs a private VOD's HLS playlist (its own, or the joined recording's) for
 * MEDIA_HLS_PLAYLIST_TTL_S, six hours by default, and Live cannot ask for less, so a person taken off the share would
 * keep playing it, and anyone they pass it to, for hours. The joined recording is not presented to them for the same
 * reason (presentRecording `join`).
 */
async function sharedWatchRefused(req, res, vod) {
    if (!res.locals.vodViaShare) return false;
    if (await access.canWatchVod(req.user, vod) !== 'share') { vodNotFound(res); return true; }
    delete vod.hls_url;
    delete vod.hls_expires_at;
    let signed = null;
    try { signed = await media.signedMediaUrl('vod', vod.id, 900); } catch (err) { console.warn('[VODs proxy] shared recording not signed:', err.message); }
    if (!signed || !signed.url) { res.status(502).json({ error: 'The recording could not be opened just now: try again', retry: true }); return true; }
    vod.file_url = vod.playback_url = media.publicUrl(signed.url);
    return false;
}

function mediaErr(res, err, fallback) {
    if (err && err.name === 'MediaApiError' && err.status) {
        return res.status(err.status).json(err.body || { error: err.message });
    }
    console.warn('[VODs proxy]', err && err.message);
    return res.status(502).json({ error: fallback || 'Media service unavailable' });
}

// Overlay Live-owned user fields (username/display_name/avatar) onto Media rows —
// the SPA's cards render them and Media only stores our opaque user_id.
/**
 * A VOD shell that was created but never got any media (status still pending, no bytes, no
 * thumbnail) and is old enough that no ingest is coming — hidden from lists so it can't show
 * up as a blank 0:00 card. (Media keeps the row; the recorder's _abort deletes its own.)
 */
function isGhostVod(v) {
    if (!v || v.status !== 'pending' || v.is_recording) return false;
    if ((v.duration || v.duration_seconds || 0) > 0 || (v.file_size || 0) > 0 || v.thumbnail_url) return false;
    const t = Date.parse(String(v.created_at || '').replace(' ', 'T') + (String(v.created_at || '').includes('Z') ? '' : 'Z'));
    return Number.isFinite(t) && Date.now() - t > 10 * 60 * 1000;
}

async function withUserFields(row) {
    if (!row) return row;
    if (row.user_id != null) {
        const u = await db.getChannelIdentity(row.user_id);
        if (u) {
            row.creator_subject_id = u.subject_id;
            row.username = u.username;
            row.display_name = u.display_name || u.username;
            row.avatar_url = row.avatar_url || u.avatar_url;
            row.profile_color = row.profile_color || u.profile_color;
        }
    }
    // Media returns its own paths relative — absolutize onto MEDIA_PUBLIC_URL
    // so the SPA doesn't resolve them against Live's origin.
    // playback_url is Media's HLS playlist when the VOD has one, else the file; file_url is always the file.
    media.setPlaybackUrls(row, 'vod');
    if (row.thumbnail_url) row.thumbnail_url = media.publicUrl(row.thumbnail_url);
    // AI overview is Live-owned (vod_ai_state) — overlay short + full for the cards
    // (the expander swaps the short teaser for the full text).
    if (row.id != null && (!row.ai_overview_short || !row.ai_overview)) {
        try {
            const s = await db.get('SELECT ai_overview_short, ai_overview FROM vod_ai_state WHERE vod_id = ?', [row.id]);
            if (s && s.ai_overview_short && !row.ai_overview_short) row.ai_overview_short = s.ai_overview_short;
            if (s && s.ai_overview && !row.ai_overview) row.ai_overview = s.ai_overview;
        } catch { /* best-effort */ }
    }
    return row;
}

// Media doesn't know usernames — translate a ?username= filter to user_id here.
async function usernameToUserId(query) {
    const q = { ...query };
    // Public lists only. Media honours these for the app key, which every call through here carries,
    // so a browser adding ?include_private=1 listed anyone's private VODs. Owner lists live on /mine.
    delete q.include_private; delete q.include_unlisted; delete q.real;
    const username = String(q.username || '').trim();
    delete q.username;
    if (username) {
        const u = await db.getUserByUsername(username);
        q.user_id = u ? u.id : -1;   // unknown username → empty list, like before
    }
    return q;
}

async function ownVodOrModerator(req, res) {
    let vod;
    try { vod = await media.getVod(req.params.id); } catch (err) { mediaErr(res, err, 'VOD not found'); return null; }
    if (!vod) { res.status(404).json({ error: 'VOD not found' }); return null; }
    let owns = vod.user_id === req.user.id;
    if (!owns && vod.stream_id) { const s = await db.getStreamById(vod.stream_id); if (s && s.user_id === req.user.id) owns = true; }
    if (!owns) owns = permissions.canModerateContentOwner(req.user, vod.user_id ? await db.getUserById(vod.user_id) : null);
    if (!owns) {
        // Someone who may not even see a private VOD is not told it exists.
        if (!await access.canView(req.user, vod)) vodNotFound(res);
        else res.status(403).json({ error: 'Not authorized' });
        return null;
    }
    return vod;
}

// ══════════════════════════════════════════════════════════════
//  CHUNKED VOD RECORDING (browser MediaRecorder → Media chunks API)
// ══════════════════════════════════════════════════════════════

router.post('/stream/:streamId/chunk', requireAuth, memUpload.single('chunk'), async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId);
        if (!req.file) return res.status(400).json({ error: 'No chunk data' });
        const stream = await db.getStreamById(streamId);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !permissions.can(req.user, 'staff.streams.manage')) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        const vodPolicy = await db.getChannelVodRecordingPolicyByUserId(stream.user_id, stream.managed_stream_id);
        if (!vodPolicy.recordingEnabled) {
            if (recorder.getActiveRecording(streamId)) recorder.finalizeStream(streamId).catch(() => {});
            return res.status(403).json({
                error: vodPolicy.forcedDisabled
                    ? 'VOD recording is disabled by admin for this channel'
                    : 'VOD recording is disabled for this channel',
            });
        }

        let rec = recorder.getActiveRecording(streamId);
        let created = false;
        if (rec && rec.type !== 'chunks') {
            // The server is already recording this stream itself (RTP/RTMP ingest into Media).
            // Browser chunks are only the fallback for when it is not — accepting them here used
            // to create a fresh VOD shell per chunk (one every 30 s) that never got a file: the
            // blank 0:00 cards. Drop the chunk and tell the browser to stop sending them.
            return res.json({ vodId: rec.vodId || null, status: 'server-recording', skipped: true });
        }
        if (!rec) {
            // A chunk opens a new VOD only for a stream that is still live, and only when it starts a WebM file. After
            // Live ended Maticus's stream (2026-10-23 23:31, ingest_ended) his browser kept sending its 30-second
            // slices: each one with no recording open made a new VOD from a mid-stream slice with no header, which
            // nothing could play (5939, 5940). The browser stops on stream-ended and restarts its recorder (a slice
            // with a header) on needs-header.
            const refused = chunkOpensVod(stream, req.file.buffer);
            if (refused) return res.status(409).json(refused);
            const visibility = await db.resolveStreamVodVisibility(stream);
            const { id } = await media.createVod({
                title: stream.title || 'Stream Recording',
                stream_id: streamId,
                managed_stream_id: stream.managed_stream_id || undefined,
                user_id: stream.user_id,
                visibility,
                meta: { protocol: stream.protocol || 'browser', chunked: true },
            });
            try { await require('../rundown/visibility').seedVodVisibility(streamId, visibility); } catch { /* best effort */ }
            rec = recorder.registerChunkSession(streamId, id, visibility);
            created = true;
        }
        rec.chunkCount = (rec.chunkCount || 0) + 1;

        await media.uploadVodChunk(rec.vodId, {
            buffer: req.file.buffer,
            filename: req.file.originalname || 'chunk.webm',
            contentType: req.file.mimetype || 'video/webm',
        }, { segmentId: req.body?.segmentId || req.query.segmentId || '1' });

        res.json({ vodId: rec.vodId, chunkIndex: created ? 0 : rec.chunkCount, status: created ? 'created' : 'appended' });
    } catch (err) {
        mediaErr(res, err, 'Failed to save chunk');
    }
});

router.post('/stream/:streamId/finalize', requireAuth, async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId);
        const stream = await db.getStreamById(streamId);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !permissions.can(req.user, 'staff.streams.manage')) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        const rec = recorder.getActiveRecording(streamId);
        if (!rec) return res.status(404).json({ error: 'No active recording for this stream' });
        const vodId = rec.vodId;
        await recorder.finalizeStream(streamId);
        let vod = null;
        if (vodId) { try { vod = await media.getVod(vodId); } catch { /* still finalizing */ } }
        res.json({ vod: vod || (vodId ? { id: vodId, status: 'processing' } : null) });
    } catch (err) {
        mediaErr(res, err, 'Failed to finalize VOD');
    }
});

// Whether the server records this stream itself (Media ingest from the SFU or RTMP), and whether the channel records
// at all. The broadcast page asks before it starts its own fallback recorder: a second encode of the camera on the
// streamer's device (a phone's battery), and slices the chunk route above would only drop.
router.get('/stream/:streamId/recording', requireAuth, async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId, 10);
        const stream = Number.isFinite(streamId) ? await db.getStreamById(streamId) : null;
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !permissions.can(req.user, 'staff.streams.manage')) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        const policy = await db.getChannelVodRecordingPolicyByUserId(stream.user_id, stream.managed_stream_id);
        const rec = recorder.getActiveRecording(streamId);
        res.json({ recording: !!policy.recordingEnabled, server: !!(rec && rec.type !== 'chunks') });
    } catch {
        res.status(500).json({ error: 'Could not read the recording state' });
    }
});

router.get('/stream/:streamId/live', optionalAuth, async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId);
        const rec = recorder.getActiveRecording(streamId);
        if (!rec || !rec.vodId || rec.clipsOnly) return res.status(404).json({ error: 'No active VOD recording' });
        let vod = null;
        try { vod = await media.getVod(rec.vodId); } catch { /* Media hiccup — synthesize */ }
        // A private recording of a public live stream is still private: without Media's row, the
        // stream's own VOD visibility decides.
        const stream = await db.getStreamById(streamId);
        const probe = vod || { user_id: stream?.user_id, stream_id: streamId, visibility: stream ? await db.resolveStreamVodVisibility(stream) : 'private' };
        if (!await access.canView(req.user, probe)) return res.status(404).json({ error: 'No active VOD recording' });
        res.json({
            vod: vod || {
                id: rec.vodId,
                stream_id: streamId,
                is_recording: 1,
                duration_seconds: Math.round((Date.now() - rec.startedAt) / 1000),
            },
        });
    } catch {
        res.status(500).json({ error: 'Failed to get live VOD' });
    }
});

// The DVR bar's hover pictures come from the stream's own thumbnails
// (server/streaming/live-dvr-frames.js), never Media's object timeline: the
// rows carry no object_id and the timeline service is off. Same-origin, so the
// bar fetches the index with its own credentials; null unless the reader may
// see this stream's pictures (same gate as the picture route itself).
async function liveDvrFramesUrl(req, vod, recording) {
    try {
        if (!recording || require('../drill').enabled) return null;
        const streamId = Number(vod.stream_id);
        if (!Number.isSafeInteger(streamId) || streamId <= 0) return null;
        const frames = require('../streaming/live-dvr-frames');
        const checked = await frames.checkAccess(req, streamId, { vod });
        if (checked.denied || String(checked.rec.vodId) !== String(vod.id)) return null;
        // The part's own index: a new part is a new URL, so the bar drops the old part's pictures.
        return new URL(frames.indexUrl(streamId, checked.rec.vodId), `${req.protocol}://${req.get('host')}`).href;
    } catch { return null; }   // optional discovery never breaks ordinary DVR playback
}

router.get('/:id/live-info', optionalAuth, async (req, res) => {
    try {
        const vod = await loadVisibleVod(req, res, req.params.id);
        if (!vod) return;
        const recording = vod.status === 'recording' || !!vod.is_recording;
        const publicVod = (vod.visibility || (vod.is_public ? 'public' : 'private')) !== 'private';
        // The canonical recording object's timeline is the current marker feed: it carries the saved
        // markers (and every part, including earlier ones) whereas the D15 per-VOD frame projection
        // omits saved markers. Its parts map canonical elapsed seconds to stream seconds.
        let markerFeed = null;
        try {
            const rec = vod.recording;
            if (rec && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(rec.id || '')) && publicVod) {
                // Keep every part with a placement on the recording, even an incomplete new part with
                // zero duration or no known stream offset: the browser needs it to recognize ambiguous
                // markers (and its partial active part) instead of clicking an older VOD.
                const parts = (await require('../streaming/recordings').presentParts(rec))
                    .filter((p) => Number.isFinite(p.start_sec) && p.start_sec >= 0)
                    .map((p) => ({
                        vod_id: p.vod_id, start_sec: p.start_sec,
                        duration_sec: Number.isFinite(p.duration_sec) && p.duration_sec > 0 ? p.duration_sec : 0,
                        stream_offset_sec: Number.isFinite(p.stream_offset_sec) && p.stream_offset_sec >= 0 ? p.stream_offset_sec : null,
                    }));
                if (parts.length) {
                    markerFeed = {
                        url: media.vodTimelineUrl(rec.id),
                        object_id: rec.id,
                        active_vod_id: Number(vod.id),
                        parts,
                    };
                }
            }
        } catch { markerFeed = null; }
        res.json({
            id: vod.id,
            duration: vod.duration || vod.duration_seconds || 0,
            fileSize: vod.file_size || 0,
            isRecording: recording,
            // While it records, Media rewrites a fully indexed copy of the growing file about once a
            // minute (the first pass ~30 s in, which also stores file_size) and serves that copy at
            // /v/<id>. Its rows carry no `seekable` field, so this was false for every live recording
            // and the VOD page's tail refresh (public/js/app-media.js) never ran: a viewer stayed at
            // the length the recording had when they opened it.
            seekable: !!vod.seekable || !recording || (Number(vod.file_size) || 0) > 0,
            // An MP4 recording (RTMP, OBS) seeks through Media's playlist over the file as it grows (/v/<id>/dvr.m3u8):
            // no copy of the recording per pass. Public and unlisted only: an HLS player sends no credentials.
            dvr_hls: recording && /\.mp4$/i.test(String(vod.file_path || '')) && publicVod
                ? media.vodDvrPlaylistUrl(vod.id) : null,
            // Hover-preview frames index: the stream's own thumbnails (per-part,
            // access-checked). The old Media object timeline stays out of it:
            // rows carry no object_id and the timeline service is off.
            frames_url: await liveDvrFramesUrl(req, vod, recording),
            marker_feed: markerFeed,
        });
    } catch (err) {
        mediaErr(res, err, 'Failed to get live info');
    }
});

// ══════════════════════════════════════════════════════════════
//  VOD LIST / DETAIL / MANAGEMENT
// ══════════════════════════════════════════════════════════════

router.get('/', optionalAuth, async (req, res) => {
    try {
        const out = await media.listVods(await usernameToUserId(req.query), { whole: true });
        const vods = (await Promise.all((out?.vods || (Array.isArray(out) ? out : [])).filter(isPublic).filter(v => !isGhostVod(v)).map(withUserFields))).map((v) => takeViews(v));
        res.json({
            vods,
            total: out?.total ?? vods.length,
            limit: out?.limit ?? parseInt(req.query.limit || '20', 10),
            offset: out?.offset ?? parseInt(req.query.offset || '0', 10),
            hasMore: out?.hasMore ?? false,
            streamers: out?.streamers || [],
            activeFilter: String(req.query.username || '').trim() || null,
        });
    } catch (err) {
        mediaErr(res, err, 'Failed to list VODs');
    }
});

router.get('/mine', requireAuth, async (req, res) => {
    try {
        // App-key call (not the user's JWT): Live already authenticated the owner,
        // and Media only honors include_private for the owning app.
        const out = await media.listVods({ ...req.query, user_id: req.user.id, include_private: 1, real: 1 });
        const vods = (await Promise.all((out?.vods || (Array.isArray(out) ? out : [])).filter(v => !isGhostVod(v)).map(withUserFields))).map((v) => takeViews(v, { owner: true }));
        res.json({ vods, total: out?.total ?? vods.length, limit: out?.limit ?? vods.length, offset: out?.offset ?? 0 });
    } catch (err) {
        mediaErr(res, err, 'Failed to list VODs');
    }
});

router.post('/bulk-delete-old', requireAuth, async (req, res) => {
    try {
        const olderThanDays = parseInt(req.body?.olderThanDays, 10);
        const deleteVods = req.body?.deleteVods !== false;
        const deleteClips = req.body?.deleteClips !== false;
        const action = ['delete', 'public', 'unlisted', 'private'].includes(req.body?.action) ? req.body.action : 'delete';
        if (!Number.isFinite(olderThanDays) || olderThanDays < 1) {
            return res.status(400).json({ error: 'olderThanDays must be a positive integer' });
        }
        if (!deleteVods && !deleteClips) {
            return res.status(400).json({ error: 'Select at least one media type to delete' });
        }
        const cutoff = Date.now() - olderThanDays * 86400_000;
        const tooOld = (row) => {
            const t = Date.parse(String(row.created_at || '').replace(' ', 'T') + (String(row.created_at || '').includes('Z') ? '' : 'Z'));
            return Number.isFinite(t) && t <= cutoff;
        };
        let vodCount = 0, clipCount = 0, vodFailed = 0, clipFailed = 0;
        if (deleteVods) {
            const out = await media.listVods({ user_id: req.user.id, include_private: 1, limit: 1000 });
            for (const v of (out?.vods || [])) {
                if (!tooOld(v) || v.is_recording) continue;
                // Only what Media confirmed counts: a refused or timed-out call is reported as failed, not done.
                const ok = await (action === 'delete' ? media.deleteVod(v.id) : media.updateVod(v.id, { visibility: action })).then(() => true, () => false);
                if (!ok) { vodFailed++; continue; }
                if (action === 'delete') await purge.afterDelete('vod', v.id);
                else await require('../rundown/visibility').noteVodChange(v.id, v.stream_id, action, []).catch(() => {});
                vodCount++;
            }
        }
        if (deleteClips) {
            const out = await media.listClips({ user_id: req.user.id, include_private: 1, limit: 1000 });
            for (const c of (out?.clips || [])) {
                if (!tooOld(c)) continue;
                // A clip of another channel is under that channel's rules here too, as it is one by one (clips.js).
                const { deleteRight, visibilityRight } = require('./clips').rights;
                if (await (action === 'delete' ? deleteRight : visibilityRight)(req.user, c) !== 'yes') continue;
                const ok = await (action === 'delete' ? media.deleteClip(c.id) : media.updateClip(c.id, { visibility: action })).then(() => true, () => false);
                if (!ok) { clipFailed++; continue; }
                if (action === 'delete') await purge.afterDelete('clip', c.id);
                clipCount++;
            }
        }
        const failed = { vods: vodFailed, clips: clipFailed };
        if (action !== 'delete') return res.json({ olderThanDays, action, updated: { vods: vodCount, clips: clipCount }, failed });
        res.json({ olderThanDays, deleted: { vods: vodCount, clips: clipCount }, filesDeleted: { vods: vodCount, clips: clipCount }, fileDeleteErrors: 0, failed });
    } catch (err) {
        mediaErr(res, err, 'Failed to bulk delete old media');
    }
});

// AI "memory" timeline for a VOD (stream_memories stays in live.db).
router.get('/:id/memories', optionalAuth, async (req, res) => {
    try {
        // ?fresh=1 authority read (06:06): the same proof as the detail route, so a
        // sweep's fresh chapter reads can prove they bypassed every shared cache.
        const authority = req.query && req.query.fresh === '1';
        if (authority) { res.set('Cache-Control', 'no-store'); res.set('x-ov-fresh-read', '1'); }
        const vod = await loadVisibleVod(req, res, req.params.id, authority ? { headers: { 'x-ov-fresh-read': '1' } } : undefined);
        if (!vod) return;
        const streamId = vod.stream_id || null;
        if (!streamId) return res.json({ memories: [] });
        const memories = (await db.getStreamMemories(streamId) || []).map(m => ({
            offset_seconds: m.offset_seconds,
            description: db.publicMemoryText(m.description),
            tags: m.tags ? (() => { try { return JSON.parse(m.tags); } catch { return []; } })() : [],
        }));
        res.json({ memories: await inVodTime(vod, memories, 'offset_seconds', { round: false }) });
    } catch {
        res.status(500).json({ error: 'Failed to load AI timeline' });
    }
});

/** The VOD's sound cues fitted between its spoken lines (`?fit=speech` below): one clock mapping moves both. */
async function soundsFitToSpeech(vod, streamId) {
    const vodTime = require('./vod-time');
    const soundCaptions = require('../ai/sound-captions');
    const unknown = { cues: [], fit: 'unknown' };
    // Speech still being written is not known speech: a VOD still recording, or audio its stream left for the
    // transcriber (speech and sound of one segment land together, so the next segment's lines are not there yet).
    if (vod.is_recording || vod.status === 'recording' || require('../ai/stream-audio').hasPendingAudio(Number(streamId))) return unknown;
    let events, mapping;
    try {
        events = await db.getTimeline(streamId, { kind: 'sound', limit: 20000, strict: true }) || [];
        mapping = await vodTime.resolveMapping(vod, { strict: true });
    } catch { return unknown; }
    const last = events.reduce((m, e) => Math.max(m, Number(e.end_sec) || Number(e.start_sec) || 0), 0);
    // Partitioned by recorded part before merging, as the unfitted answer is: a burst never swallows the next part's opening.
    const cues = await inVodTime(vod, soundCaptions.cues(events, { spanSec: last, bounds: vodTime.streamBounds(vod, mapping) }), 'start', { round: false, mapping });
    if (!cues.length) return { cues: [], fit: 'speech' };
    const speech = await require('../ai/descriptions').vodSpeech(vod, { mapping });
    if (speech == null) return unknown;
    return { cues: soundCaptions.fitToSpeech(cues, speech, vodTime.playableEnd(vod, mapping), { parts: vodTime.playableParts(vod, mapping) }), fit: 'speech' };
}

/**
 * GET /api/vods/:id/sounds — what was heard in the VOD, as caption cues in its own time: "[laughter]", "[applause]",
 * "[music]" (item 151, C15; server/ai/sound-captions.js: a short list of tags, each above its own bar, nothing written
 * by a model). OpenVibe.Video puts them in the VOD's captions between the spoken lines. Empty for a stream recorded
 * before the timeline, or with nothing worth a tag. `?fit=speech` (a caller opts in) moves each cue into a gap between
 * the VOD's spoken lines, as its audio description is placed, and drops one with no silence near it; the answer says
 * `fit: "speech"`. When the speech is not known (a timeline or history read failed, a line has no timing, the clock
 * mapping cannot place it, the VOD is still recording or its audio still waits for the transcriber) it is
 * `{ cues: [], fit: "unknown" }`, never cues fitted as if nobody spoke: ask again, or without `fit` for the cues as
 * heard. No fitted cue ends past the VOD's playable end (vod-time.js playableEnd), nor leaves its part of a joined
 * recording (playableParts).
 */
router.get('/:id/sounds', optionalAuth, async (req, res) => {
    try {
        const vod = await loadVisibleVod(req, res, req.params.id);
        if (!vod) return;
        const streamId = vod.stream_id || null;
        if (!streamId) return res.json({ cues: [] });
        if (req.query.fit === 'speech') {
            const fitted = await soundsFitToSpeech(vod, streamId);
            if (fitted.fit === 'unknown') res.set('Cache-Control', 'no-store');
            return res.json(fitted);
        }
        const events = await db.getTimeline(streamId, { kind: 'sound', limit: 20000 }) || [];
        const last = events.reduce((m, e) => Math.max(m, Number(e.end_sec) || Number(e.start_sec) || 0), 0);
        // ONE clock partitions the merge AND maps the cues (22:21, Live review): repeats merge
        // only inside their own recorded part, never across a gap or seam into the next part's
        // opening. A failed lookup fails this answer (the player asks again) -- it is never
        // recovered by merging stream-wide and then mapping through a second, later lookup.
        const clock = await resolveMapping(vod);
        const cues = require('../ai/sound-captions').cues(events, { spanSec: last, bounds: streamBounds(vod, clock) });
        res.json({ cues: await inVodTime(vod, cues, 'start', { round: false, mapping: clock }) });
    } catch {
        res.status(500).json({ error: 'Failed to load the sounds' });
    }
});

/**
 * GET /api/vods/:id/descriptions.vtt — the VOD's audio description as a WebVTT `kind="descriptions"` track
 * (X1, consent plan 2026-10-31): short AI scene notes from Live's timeline, timed into the silences between
 * speech. Public and link VODs are described for anyone; a private VOD only answers its owner (or staff), so
 * the same visibility rule as every other VOD read applies. People are described; sex acts never are
 * (server/ai/descriptions.js + explicit.js). 404 when there is nothing to describe.
 */
router.get('/:id/descriptions.vtt', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(String(req.params.id))) return vodNotFound(res);
        const vod = await loadVisibleVod(req, res, req.params.id);
        if (!vod) return;
        if (vod.app_id && vod.app_id !== 'live') return vodNotFound(res);
        if (vod.is_recording || vod.status === 'recording') return vodNotFound(res);
        const vtt = await require('../ai/descriptions').vodVtt(vod);
        if (!vtt) return vodNotFound(res);
        res.set({
            'Content-Type': 'text/vtt; charset=utf-8',
            'Cache-Control': access.isPrivate(vod) ? 'private, no-store' : 'public, max-age=60',
            'X-Content-Type-Options': 'nosniff',
        });
        res.send(vtt);
    } catch (err) {
        console.error('[VODs] descriptions error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to load the descriptions' });
    }
});

/**
 * GET /api/vods/:id/context — everything around a VOD that isn't the file: the stream it came
 * from, its activity numbers (chat, viewers, mic moments, follows, clips), the clips cut from
 * it, and the after-show report. Shared by the VOD page, the clip page ("from this stream")
 * and cards. Cached 2 min.
 */
const _ctxCache = new Map();

/**
 * The private clips of a stream's recording, for someone who may see them (its streamer, staff). Media's public
 * clip list leaves private rows out, so a clip cut from a later part of a multi-part stream (stream 2795: VODs
 * 6025 and 6026) was missing from the recording's page for everyone but the app that owns it.
 */
async function privateStreamClips(req, vod) {
    if (!vod || !vod.stream_id) return [];
    if (!await access.canSeePrivate(req.user, vod)) return [];
    try {
        const co = await media.listClips({ stream_id: vod.stream_id, include_private: 1, order: 'views', limit: 24 });
        return (co?.clips || (Array.isArray(co) ? co : []))
            .filter((c) => c.visibility === 'private' && (c.status === 'ready' || !c.status))
            .map((c) => ({ id: c.id, title: c.title, thumbnail_url: c.thumbnail_url ? media.publicUrl(c.thumbnail_url) : null, duration_seconds: c.duration_seconds || c.duration || 0, start_time: c.start_time, view_count: viewTotal(c), by: c.display_name || c.username || null, created_at: c.created_at }));
    } catch { return []; }
}

/**
 * The after-show report's grade and headline on a recording's page. The report is written from every part of the
 * broadcast, so a public part's page shows it only when strangers may read the whole report (recap.shownToEveryone: a
 * private part hides it); the streamer sees their own, never through a shared cache. Asked on every answer, not kept
 * with the context below, since a part may go private after the context was kept (2026-12-23 review).
 */
async function contextRecap(req, data) {
    const sid = data && data.stream && data.stream.id;
    if (!sid) return { recap: null, own: false };
    try {
        const recaps = require('../recap/recap');
        // Made from the report as it is stored after the waits below (recaps.unchangedSince): the AI's words removed while
        // Media was asked, a rebuild or an erase is made again from its new version; still changing after a few tries, no
        // report line this time (2026-12-31 review of 16c8ca15).
        for (let attempt = 0; attempt < recaps.SETTLE_TRIES; attempt++) {
            const stored = await recaps.storedRecap(sid);
            // Its "moment" line and headline name only clips Media lists as public now (withClipsNow).
            const r = stored && await recaps.withClipsNow(stored.report);
            if (!r || !r.write) return { recap: null, own: false };
            const view = { stream_id: sid, grade: r.write.grade, headline: r.write.headline, moment: r.write.moment || null };
            // Asked of the stored report itself (exact): the same chain read decides, and a superseded one is not shown.
            let out;
            if (await recaps.shownToEveryone(r.stream && r.stream.id != null ? r.stream.id : sid, { exact: true })) out = { recap: view, own: false };
            else {
                const owner = r.streamer && r.streamer.id != null ? r.streamer.id : (data.streamer && data.streamer.id);
                if (!(req.user && req.user.id != null && Number(req.user.id) === Number(owner))) return { recap: null, own: false };
                out = { recap: view, own: true };
            }
            if (await recaps.unchangedSince(stored)) return out;
        }
        return { recap: null, own: false };
    } catch { return { recap: null, own: false }; }
}

router.get('/:id/context', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'VOD not found' });
        const id = parseInt(req.params.id, 10);
        // Authorise first, then read the cache. The other way round — which is how this read — let
        // a private VOD's whole context leak: the owner opens their own private VOD, the response
        // is cached under its id, and for the next two minutes any anonymous request for that id
        // is served from the cache and never reaches the visibility check below.
        let vod = null;
        try { vod = await media.getVod(id); } catch { vod = null; }
        if (!vod) return vodNotFound(res);
        const isPrivate = access.isPrivate(vod);
        if (!await access.canView(req.user, vod)) return vodNotFound(res);
        // A private VOD's context must not sit in a shared cache anywhere on the way back either.
        const cacheHeader = isPrivate ? cache.htmlHeaders({ private: true }) : 'public, max-age=60';

        const hit = _ctxCache.get(id);
        if (hit && Date.now() - hit.at < 120000) {
            const priv = await privateStreamClips(req, vod);
            const rc = await contextRecap(req, hit.data);
            // An answer with someone's private clips or report in it is theirs alone: never a shareable cache entry.
            res.set('Cache-Control', rc.own || priv.length ? cache.htmlHeaders({ private: true }) : cacheHeader);
            return res.json({ ...hit.data, clips: priv.length ? (hit.data.clips || []).concat(priv) : hit.data.clips, recap: rc.recap });
        }
        const stream = vod.stream_id ? await db.getStreamById(vod.stream_id) : null;
        const streamer = await db.getUserById(vod.user_id || (stream && stream.user_id));
        const safe = async (fn, d) => { try { const v = await fn(); return v == null ? d : v; } catch { return d; } };
        let stats = null;
        if (stream) {
            const start = String(stream.started_at || ''), end = String(stream.ended_at || new Date().toISOString().replace('T', ' ').slice(0, 19));
            // Chat totals, the sound count and the top chatters come from OpenVibe.Chat (Live's own
            // tables when Live runs chat); a Chat outage answers a cached or zero value, never a 500.
            const chatStats = (await chatReads.streamStats(stream.id)) || { messages: 0, chatters: 0, sounds: 0 };
            const topChatters = ((await chatReads.topChatters({ streamId: stream.id, limit: 3 })) || [])
                .filter(r => r.username && (r.user_id == null || Number(r.user_id) !== Number(stream.user_id)))
                .slice(0, 3)
                .map(r => ({ username: r.username, display_name: r.display_name || r.username, avatar_url: r.avatar_url || null, profile_color: r.profile_color || null, n: Number(r.count) }));
            const avg = await safe(async () => await db.get('SELECT ROUND(AVG(viewer_count), 1)::float8 AS a, COUNT(*) AS k FROM viewer_snapshots WHERE stream_id = ?', [stream.id]), { a: null, k: 0 });
            stats = {
                chat_messages: Number(chatStats.messages) || 0, chatters: Number(chatStats.chatters) || 0,
                peak_viewers: Number(stream.peak_viewers) || 0, avg_viewers: avg.k ? Number(avg.a) : null,
                sound_commands: Number(chatStats.sounds) || 0,
                rundown_takes: await safe(async () => Number((await db.get("SELECT COUNT(*) AS n FROM rundown_segments WHERE stream_id = ? AND status = 'live'", [stream.id])).n), 0),
                follows_gained: await safe(async () => (await db.get('SELECT COUNT(*) AS n FROM follows WHERE streamer_id = ? AND created_at BETWEEN ? AND ?', [stream.user_id, start, end])).n, 0),
                tips: await safe(async () => await db.get('SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0)::bigint AS t FROM channel_tips WHERE stream_id = ? OR (to_user_id = ? AND created_at BETWEEN ? AND ?)', [stream.id, stream.user_id, start, end]), { n: 0, t: 0 }),
                top_chatters: topChatters,
            };
        }
        let clips = [];
        try {
            // The whole stream's clips, not only this VOD's: a stream recorded in parts is one video whose
            // page is its first part's VOD, and a clip cut from a later part (stream 2795: VOD 6025 and 6026)
            // belongs to that page (the same list the VOD detail route answers, by stream).
            const co = await media.listClips(vod.stream_id ? { stream_id: vod.stream_id, order: 'views', limit: 12 } : { vod_id: id, order: 'views', limit: 12 });
            clips = (co?.clips || (Array.isArray(co) ? co : [])).filter(c => c.status === 'ready' || !c.status).map(c => ({ id: c.id, title: c.title, thumbnail_url: c.thumbnail_url ? media.publicUrl(c.thumbnail_url) : null, duration_seconds: c.duration_seconds || c.duration || 0, start_time: c.start_time, view_count: viewTotal(c), by: c.display_name || c.username || null, created_at: c.created_at }));
        } catch { clips = []; }
        // The recording's private clips: Media's public list has none of them, and the streamer (or staff)
        // must still find them on the recording's page. They never go into the shared cache below.
        const privateClips = await privateStreamClips(req, vod);
        const data = {
            vod: { id: vod.id, title: vod.title, thumbnail_url: vod.thumbnail_url ? media.publicUrl(vod.thumbnail_url) : null, duration_seconds: vod.duration_seconds || vod.duration || 0, view_count: viewTotal(vod), created_at: vod.created_at, visibility: vod.visibility || 'public', is_recording: !!vod.is_recording },
            stream: stream ? { id: stream.id, title: stream.title, started_at: stream.started_at, ended_at: stream.ended_at, category: require('../streaming/category').shownCategory(stream).category, protocol: stream.protocol, is_live: !!stream.is_live } : null,
            streamer: streamer ? { id: streamer.id, username: streamer.username, display_name: streamer.display_name || streamer.username, avatar_url: streamer.avatar_url || null, profile_color: streamer.profile_color || null } : null,
            stats, clips,
        };
        _ctxCache.set(id, { at: Date.now(), data });
        if (_ctxCache.size > 500) { const k = _ctxCache.keys().next().value; _ctxCache.delete(k); }
        const rc = await contextRecap(req, data);
        res.set('Cache-Control', rc.own || privateClips.length ? cache.htmlHeaders({ private: true }) : cacheHeader);
        res.json({ ...data, clips: privateClips.length ? (data.clips || []).concat(privateClips) : data.clips, recap: rc.recap });
    } catch (err) {
        console.error('[VODs] context error:', err.message);
        res.status(500).json({ error: 'Failed to load context' });
    }
});

// The recording's agent overlay, in VOD time. The same visibility check as the
// recording keeps private steps out of public watch pages.
router.get('/:id/agent-steps', optionalAuth, async (req, res) => {
    try {
        // ?fresh=1 authority read (06:06): same proof as the detail route.
        const authority = req.query && req.query.fresh === '1';
        if (authority) { res.set('Cache-Control', 'no-store'); res.set('x-ov-fresh-read', '1'); }
        const vod = await loadVisibleVod(req, res, req.params.id, authority ? { headers: { 'x-ov-fresh-read': '1' } } : undefined, { watch: true });
        if (!vod) return;
        if (access.isPrivate(vod)) res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        const row = await db.get('SELECT a.*, m.public_id, m.title FROM agent_streams a JOIN managed_streams m ON m.id = a.managed_stream_id WHERE a.vod_id = ?', [String(vod.id)]);
        if (!row) return res.json({ task: null, stream_id: null, steps: [] });
        const { stepView } = require('../agent-streams/steps');
        const rows = await db.all('SELECT * FROM agent_stream_steps WHERE managed_stream_id = ? ORDER BY at ASC, id ASC LIMIT 2000', [row.managed_stream_id]);
        const started = row.started_at ? new Date(row.started_at).getTime() : NaN;
        const part = await require('../streaming/stream-history').partForVod(vod.id).catch(() => null);
        const offset = Number(part && part.at) || 0;
        const steps = rows.map((r) => {
            const step = stepView(r);
            return { ...step, offset_seconds: Math.max(0, (new Date(step.at).getTime() - started) / 1000 - offset) };
        }).filter((step) => Number.isFinite(step.offset_seconds));
        const task = typeof row.task === 'string' ? JSON.parse(row.task) : row.task;
        res.json({ task: task && task.title || row.title || vod.title, stream_id: row.public_id, steps });
    } catch (err) { mediaErr(res, err, 'Agent steps unavailable'); }
});

router.get('/:id', optionalAuth, async (req, res) => {
    try {
        // Fetched with the app's authority (no acting user): Live decides who sees what, so staff
        // can open a private VOD, and everyone else gets the missing-VOD answer — never a stub
        // carrying the title and username, which is what anonymous callers used to get.
        // ?fresh=1 is the authority read other services gate on (serve-time rechecks): any
        // header opts the Media read out of media-client's shared-read cache, and no view is
        // recorded. Who may see it is unchanged -- freshness and counting only.
        const authority = req.query && req.query.fresh === '1';
        if (authority) { res.set('Cache-Control', 'no-store'); res.set('x-ov-fresh-read', '1'); }
        const vod = await loadVisibleVod(req, res, req.params.id, authority ? { headers: { 'x-ov-fresh-read': '1' } } : undefined, { watch: true });
        if (!vod) return;
        // Capture the raw Media presentation before Live enriches/mutates the row.
        const presentedMediaPlan = mediaPlanOf(vod);
        delete vod.source_revision; // only Live issues this field

        if (access.isPrivate(vod)) res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        // The lookups below do not depend on each other: they run together (they ran one after another, Media's clip
        // list and Community's comment count included).
        const ip = requesterIp(req);
        const [, stream, st, co, inserted, comments] = await Promise.all([
            withUserFields(vod),
            vod.stream_id ? db.getStreamById(vod.stream_id).catch(() => null) : null,
            db.getVodAiState(vod.id).catch(() => null),
            media.listClips(vod.stream_id ? { stream_id: vod.stream_id } : { vod_id: vod.id }).catch(() => null),
            // Unique-view tracking stays local (content_views is a Live table); an authority read records none.
            authority ? Promise.resolve(null) : db.run('INSERT INTO content_views (content_type, content_id, ip) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', ['vod', vod.id, ip]).catch(() => null),
            // An authority read resolves no comment count: resolving can CREATE the thread in Community.
            authority ? Promise.resolve(null) : commentCount('vod', vod.id, vod.title, req.ip).catch(() => null),   // null when Community is unreachable
        ]);

        // Enrich with local stream details for chat replay.
        if (vod.stream_id) {
            // One part of a stream recorded in parts: where it starts in the stream (seconds since stream_started_at),
            // so chat replay and other stream-time things land at the right place in it.
            const part = await require('../streaming/stream-history').partForVod(vod.id).catch(() => null);
            if (part) { vod.stream_offset_sec = part.at; vod.part = part.part; }
            if (stream) {
                vod.stream_started_at = stream.started_at;
                vod.stream_ended_at = stream.ended_at;
                const cat = require('../streaming/category').shownCategory(stream);   // the streamer's pick first
                vod.stream_category = cat.category;
                vod.stream_category_inferred = cat.inferred;   // shown as "inferred" (roadmap 33.4)
                vod.stream_peak_viewers = stream.peak_viewers;
            }
        }
        if (vod.thumbnail_url) vod.thumbnail_url = media.publicUrl(vod.thumbnail_url);

        // Overlay Live-owned AI state (overview + transcript live in vod_ai_state).
        try {
            if (st) {
                if (st.ai_overview_short) { vod.ai_overview_short = st.ai_overview_short; vod.ai_overview = st.ai_overview || vod.ai_overview || st.ai_overview_short; }
                if (st.ai_transcript_json) {
                    vod.ai_transcript_json = st.ai_transcript_json;
                    try { vod.ai_transcript = JSON.parse(st.ai_transcript_json).map(s => s.text).join(' ').trim() || vod.ai_transcript; } catch { /* */ }
                    // The full pass's language, as it was registered for the source captions track (M33).
                    const lang = captionLang(st.caption_publish_lang);
                    if (lang) vod.transcript_lang = lang;
                }
                vod.transcript_status = st.transcript_status || vod.transcript_status;
            }
            // Until the full pass is in (it runs after the stream, and waits while the box is busy: VOD 6026 had none
            // for half an hour, 2026-10-26), the captions heard while it was live stand in, in the VOD's own time.
            if (!st || !st.ai_transcript_json) {
                const live = await liveTranscript(vod.id);
                if (live.length) {
                    vod.ai_transcript_json = JSON.stringify(live);
                    vod.ai_transcript = live.map((x) => x.text).join(' ');
                    vod.transcript_source = 'live';
                    const lang = trackLang(live);
                    if (lang) vod.transcript_lang = lang;
                }
            }
        } catch { /* */ }

        // One video over a stream recorded in parts (streaming/recordings.js; OpenVibe.Media docs/recordings.md).
        // A person let in by a private agent stream's share is not handed the joined recording's six-hour playlist
        // (sharedWatchRefused): they get this part, the same shape as a recording whose parts are not joined yet.
        const join = !res.locals.vodViaShare;
        try { await presentRecording(vod, { join }); } catch (err) { console.warn('[VOD] recording:', err.message); }
        // Only a complete bounded VOD proof is emitted. Keep Live’s local time mapping
        // separate from raw Media fields and never substitute this stamp for viewer access.
        const sourceRevision = await verifiedSourceRevision(vod, presentedMediaPlan, {
            readVod: (id, signal) => media.getVod(id, { headers: { 'x-ov-fresh-read': '1' }, signal }),
            presentCurrent: (raw) => db.tx(async () => {
                if (!raw.stream_id) return null;
                const history = require('../streaming/stream-history');
                const streamNow = await db.getStreamById(raw.stream_id);
                if (!streamNow) return null;
                const partNow = await history.partForVod(raw.id, { strict: true });
                const current = { ...raw, stream_started_at: streamNow.started_at, stream_ended_at: streamNow.ended_at };
                if (partNow) current.stream_offset_sec = partNow.at;
                await presentRecordingShape(current, { strict: true }, { join });
                return current;
            }, { isolation: 'repeatable read', readOnly: true, retries: 0 }),
        });
        if (sourceRevision) vod.source_revision = sourceRevision;
        // The streams that were drawn over it, to play over it again (streaming/pip-history.js).
        try { vod.pips = await pipsForVod(vod, stream); } catch (err) { console.warn('[VOD] pips:', err.message); vod.pips = []; }
        // The robot's stage game, played over it again (OpenVibe.Bot keeps it on tape; ./stage-tape.js).
        try { const tape = await require('./stage-tape').stageTape(vod, stream); if (tape) vod.stage_tape = tape; } catch (err) { console.warn('[VOD] stage tape:', err.message); }

        const clips = co?.clips || (Array.isArray(co) ? co : []);
        try {
            if (inserted && inserted.changes > 0) {
                const count = await db.get('SELECT COUNT(*) as c FROM content_views WHERE content_type = ? AND content_id = ?', ['vod', vod.id]);
                vod.view_count = Math.max(Number(vod.view_count) || 0, count.c);
            }
        } catch { /* */ }

        vod.comment_count = comments;
        // Project the Media object id (M41): Media's legacy projection omits it, but caption/AI
        // consumers downstream (OpenVibe.Video) need the authoritative med_ id under the same
        // visibility gate this handler already applied. Fail-soft: absent when unresolvable.
        try {
            const obj = await media.getObjectV2(`legacy:${media.MEDIA_APP_ID}:vod:${vod.id}`, { timeoutMs: 2000, fresh: Boolean(authority) });
            const oid = obj && (obj.id || obj.object_id);
            if (typeof oid === 'string' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(oid)) vod.object_id = oid;
        } catch { /* best-effort projection */ }
        // The one view store (Media, POST /api/v1/views): views and engaged viewers for this recording page.
        // Views (Task 14): public counts for everyone; the owner's own recording also gets real numbers under
        // views_real (counts.real never leaves the server).
        const owner = !!(req.user && Number(req.user.id) === Number(vod.user_id));
        try {
            const c = (await media.viewCounts([{ service: 'media', kind: 'vod', id: String(vod.id) }], { real: owner }))[`media:vod:${vod.id}`] || null;
            const shaped = splitCounts(c, { owner });
            vod.counts = shaped.counts;
            if (shaped.views_real) vod.views_real = shaped.views_real; else delete vod.views_real;
        } catch { vod.counts = null; delete vod.views_real; }
        for (const c of clips) takeViews(c);
        if (await sharedWatchRefused(req, res, vod)) return;
        res.json({ vod, clips });
    } catch {
        res.status(500).json({ error: 'Failed to get VOD' });
    }
});

// The URL its file downloads from (OpenVibe.Video's Download menu): Media's bytes as an attachment named ?name, signed
// for a private VOD (its owner, staff). See ./download-url.js.
router.get('/:id/download-url', optionalAuth, async (req, res) => {
    try {
        const vod = await loadVisibleVod(req, res, req.params.id);
        if (!vod) return;
        res.set('Cache-Control', 'private, no-store');
        res.json(await require('./download-url').downloadUrl('vod', vod, req.query.name));
    } catch (err) {
        mediaErr(res, err, 'Failed to get the download link');
    }
});

router.put('/:id', requireAuth, async (req, res) => {
    const vod = await ownVodOrModerator(req, res);
    if (!vod) return;
    try {
        const { title, description, is_public, visibility } = req.body || {};
        // L1: a creator labels a VOD here (MediaHub's manage form and the SPA both call this route), and a
        // suggestion the creator confirms leaves `suggested`. Media stores the shape; Live forwards it.
        const nextLabels = req.body && req.body.labels !== undefined ? contentLabels.parseLabels(req.body.labels) : undefined;
        if (nextLabels === null) return res.status(400).json({ error: 'labels must be a list of known labels' });
        const fields = {};
        if (title !== undefined) fields.title = title;
        if (description !== undefined) fields.description = description;
        if (visibility !== undefined) fields.visibility = visibility;
        else if (is_public !== undefined) fields.visibility = is_public ? 'public' : 'private';
        if (nextLabels !== undefined) fields.labels = nextLabels;
        await media.updateVod(req.params.id, fields);
        // The recording decides first: the write-up of that stream follows at once (design 2026-11-06).
        if (fields.visibility) await require('../rundown/visibility').noteVodChange(req.params.id, vod.stream_id, fields.visibility, []);
        res.json({ vod: await media.getVod(req.params.id).catch(() => ({ ...vod, ...fields })) });
    } catch (err) {
        mediaErr(res, err, 'Failed to update VOD');
    }
});

router.post('/bulk', requireAuth, async (req, res) => {
    try {
        const { ids, action } = req.body || {};
        if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'No ids provided' });
        if (!['delete', 'public', 'unlisted', 'private'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
        let done = 0, skipped = 0;
        for (const rawId of ids.slice(0, 500)) {
            const id = parseInt(rawId, 10);
            if (!id) { skipped++; continue; }
            let vod = null;
            try { vod = await media.getVod(id); } catch { /* */ }
            if (!vod) { skipped++; continue; }
            let owns = vod.user_id === req.user.id;
            if (!owns && vod.stream_id) { const s = await db.getStreamById(vod.stream_id); if (s && s.user_id === req.user.id) owns = true; }
            if (!owns) owns = permissions.canModerateContentOwner(req.user, vod.user_id ? await db.getUserById(vod.user_id) : null);
            if (!owns) { skipped++; continue; }
            try {
                if (action === 'delete') { await media.deleteVod(id); await purge.afterDelete('vod', id); }
                else { await media.updateVod(id, { visibility: action }); await require('../rundown/visibility').noteVodChange(id, vod.stream_id, action, []); }
                done++;
            } catch { skipped++; }
        }
        res.json({ done, skipped });
    } catch {
        res.status(500).json({ error: 'Bulk action failed' });
    }
});

// What came from a VOD (12-12, the owner: "When deleting a VOD, it should check for any related clips, AI analysis,
// transcripts, timelines, thumbnails, pastes, feed, etc related to that VOD and then ask the user with a list of related
// stuff they can additionally delete along with it"). Its comments, AI state (analysis, transcript, chapters), search
// document and Rundown segments always go with it (purge.js). What may go too, on request: the clips its streamer and the
// AI made from it (other people's stay theirs), and the stream's AI moments when this is the stream's only recording.
// Read before the delete: Media lists clips by the VOD while it still has it.
// The streamer's own pastes from the stream (screenshots, AI moments' pictures; Community's ?stream_id=&mine=1, as them),
// kept only when they name this stream and belong to them, whatever Community answers. Only for the streamer's own delete.
async function streamPastesOf(streamId, ownerId) {
    if (!streamId || !ownerId) return [];
    const pastes = require('../pastes-client');
    const subject = await pastes.subjectForLiveUser(ownerId).catch(() => null);
    if (!subject) return [];
    const out = await pastes.request('GET', '', { query: { stream_id: streamId, mine: 1, limit: 200 }, act: { liveUserId: ownerId }, timeoutMs: 8000 }).catch(() => null);
    const rows = Array.isArray(out && out.pastes) ? out.pastes : [];
    return rows.filter((p) => p && p.slug && p.owner_subject === subject && p.stream_ref && p.stream_ref.service === 'live' && String(p.stream_ref.id) === String(streamId));
}

async function ownerIdOf(vod) {
    let ownerId = Number(vod.user_id) || null;
    if (!ownerId && vod.stream_id) { const s = await db.getStreamById(vod.stream_id).catch(() => null); ownerId = s ? Number(s.user_id) : null; }
    return ownerId;
}
async function relatedOf(vod, viewerId = null) {
    const ownerId = await ownerIdOf(vod);
    // Made from this recording: the lookup also brings the stream's clips from its other parts, and those stay with them. A clip
    // that names no recording is this one's only when the stream has no other.
    const found = await require('./lookups').streamClips(vod.stream_id || null, vod.id).catch(() => []);
    const alone = vod.stream_id ? await onlyRecording(vod) : true;
    const clips = found.filter((c) => (c.vod_id == null ? alone : Number(c.vod_id) === Number(vod.id)));
    // Those that name no recording and stay with the stream, counted so the sheet can say so.
    const unnamed = alone ? 0 : found.filter((c) => c.vod_id == null).length;
    const theirs = (c) => !(c.auto_generated === true || Number(c.auto_generated) === 1) && !(ownerId && Number(c.user_id) === ownerId);
    const mine = clips.filter((c) => !theirs(c));
    let moments = 0;
    // Another recording of the same stream keeps them: they are the stream's, not this part's (also when nobody can say).
    if (vod.stream_id && alone) {
        const n = await db.get('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = ?', [vod.stream_id]).catch(() => null);
        moments = Number(n && n.n) || 0;
    }
    let ai = false;
    try { ai = !!(await db.get('SELECT 1 AS x FROM vod_ai_state WHERE vod_id = ? LIMIT 1', [vod.id])); } catch { /* */ }
    // The stream's pastes go with the stream's last recording only, and only when its streamer deletes it.
    const pastes = vod.stream_id && ownerId && Number(viewerId) === ownerId && alone
        ? await streamPastesOf(vod.stream_id, ownerId) : [];
    return { mine, others: clips.length - mine.length, unnamed, moments, ai, pastes, ownerId };
}
/** Whether Media says this is the stream's one recording: later parts and one still being made are asked for too, and an
 *  answer that does not name this recording proves nothing. */
async function onlyRecording(vod) {
    try {
        const r = await media.listVods({ stream_id: vod.stream_id, include_private: 1, include_parts: 1, include_recording: 1, limit: 5 }, { timeoutMs: 8000 });
        const parts = (Array.isArray(r) ? r : ((r && (r.vods || r.items)) || [])).filter(Boolean);
        return parts.length > 0 && parts.every((p) => Number(p.id) === Number(vod.id));
    } catch { return false; }
}

// Media's own preview of the delete (GET /vods/:id/deletion-preview, plan 16), behind LIVE_VOD_DELETE_PREVIEW=1 (off by
// default): the owner and the exact UTC time it was made, that it cannot be undone, a retention hold that blocks it, a
// recording it would stop, and the clips that would stop playing or could not finish. Media is asked as the VOD's owner,
// so a clip someone else keeps private is not even counted. Anything Media cannot answer leaves the sheet as it was.
const deletePreviewOn = () => process.env.LIVE_VOD_DELETE_PREVIEW === '1';
const ONGOING = new Set(['active', 'stale', 'unknown', 'none']);
async function deletionPreviewOf(vod, ownerId) {
    if (!deletePreviewOn() || !ownerId) return null;
    let p;
    try { p = await media.vodDeletionPreview(vod.id, { actingUser: ownerId, timeoutMs: 5000 }); } catch { return null; }
    if (!p || !p.vod || Number(p.vod.id) !== Number(vod.id)) return null;
    const at = Date.parse(p.vod.created_at);
    const ownerUserId = Number(p.vod.owner_user_id) || ownerId;
    const owner = await db.getUserById(ownerUserId).catch(() => null);
    const recording = p.ongoing && p.ongoing.recording && ONGOING.has(p.ongoing.recording.state) ? p.ongoing.recording.state : 'none';
    const n = (v) => Math.max(0, Number(v) || 0);
    const clips = p.clips || {};
    return {
        owner: { id: ownerUserId, username: owner ? owner.username : null },
        created_at: Number.isFinite(at) ? new Date(at).toISOString() : null,
        timezone: 'UTC',
        irreversible: true,
        can_delete: p.can_delete !== false,
        held: !!(p.blocked && p.blocked.code === 'media.object.held'),
        recording,
        // true: deleting stops it; null: Media cannot tell; false: nothing is running.
        stops_on_delete: p.ongoing ? (p.ongoing.stops_on_delete === null ? null : !!p.ongoing.stops_on_delete) : false,
        clips: { total: n(clips.total), stops_playing: n(clips.stops_playing), cannot_finish: n(clips.cannot_finish), keeps_playing: n(clips.keeps_playing) },
    };
}

router.get('/:id/related', requireAuth, async (req, res) => {
    const vod = await ownVodOrModerator(req, res);
    if (!vod) return;
    res.set('Cache-Control', 'no-store');
    // Media's preview runs beside the lookups, not after them: its 5 s wait must not push the sheet's read past the
    // browser's 20 s (app.js api()), which would lose the clips, moments and pastes it offers.
    const [r, preview] = await Promise.all([relatedOf(vod, req.user.id), ownerIdOf(vod).then((ownerId) => deletionPreviewOf(vod, ownerId))]);
    res.json({
        title: vod.title || null,
        // unnamed: the stream's clips that name no recording and stay, whatever is chosen (another recording of it is left).
        clips: { yours: r.mine.length, others: r.others, unnamed: r.unnamed },
        moments: r.moments,
        pastes: r.pastes.length,
        // Always removed with it (server/media-proxy/purge.js).
        goes_with_it: { comments: true, ai: r.ai, rundown: true },
        preview,
    });
});

// What Media did with the video's stored copies (OpenVibe.Media #799, plan 16): { state, copies: [{ where, file?, primary,
// result, retry_in_s?, reason? }] }, passed on checked so the delete sheet can say which copies went and which Media is
// still retrying. A Media without it answers a bare message: deletion is null, and the sheet says only what Live did.
const DELETION_STATES = new Set(['deleted', 'retrying', 'in_progress', 'incomplete', 'held', 'nothing_stored']);
const COPY_RESULTS = new Set(['deleted', 'not_there', 'retrying', 'failed']);
function deletionOf(out) {
    const d = out && typeof out === 'object' ? out.deletion : null;
    if (!d || !DELETION_STATES.has(d.state)) return null;
    const copies = (Array.isArray(d.copies) ? d.copies : []).slice(0, 12)
        .filter((c) => c && /^[a-z0-9]{1,12}$/.test(String(c.where)) && COPY_RESULTS.has(c.result))
        .map((c) => {
            const copy = { where: String(c.where), primary: c.primary === true, result: c.result };
            if (c.file === 'master') copy.file = 'master';
            const wait = Number(c.retry_in_s);
            if (c.result === 'retrying' && Number.isFinite(wait) && wait > 0) copy.retry_in_s = Math.min(86400, Math.ceil(wait));
            if (c.result === 'failed' && c.reason === 'not_configured') copy.reason = 'not_configured';
            return copy;
        });
    return { state: d.state, copies };
}

router.delete('/:id', requireAuth, async (req, res) => {
    const vod = await ownVodOrModerator(req, res);
    if (!vod) return;
    // { with: ['clips', 'moments'] }: what came from it goes too (the delete sheet, public/js/vod-delete.js).
    const wanted = new Set(Array.isArray(req.body && req.body.with) ? req.body.with.map(String) : []);
    const related = wanted.has('clips') || wanted.has('moments') || wanted.has('pastes') ? await relatedOf(vod, req.user.id).catch(() => null) : null;
    try {
        const deletion = deletionOf(await media.deleteVod(req.params.id));
        await purge.afterDelete('vod', req.params.id);
        // The stream remembers its replay was deleted (migration 0044): once Media has no part left for it, the home's
        // Recently Online says "Replay deleted by the streamer", not "Not recorded" (11-20, RePlayer009's VOD 6632).
        if (vod.stream_id) {
            const stream = await db.getStreamById(vod.stream_id).catch(() => null);
            const by = stream && stream.user_id === req.user.id ? 'streamer' : (vod.user_id === req.user.id ? 'streamer' : 'moderator');
            await db.run('UPDATE streams SET replay_removed_at = ov_now(), replay_removed_by = ? WHERE id = ?', [by, vod.stream_id])
                .catch((err) => console.warn('[VOD] could not note the deleted replay on its stream:', err.message));
        }
        const removed = {};
        // 'keep:unnamed': the sheet told them the stream's clips that name no recording stay (Media could not say then that
        // this was the stream's only recording, or another tab has since deleted the other part), so they stay.
        const goes = related ? related.mine.filter((c) => !(wanted.has('keep:unnamed') && c.vod_id == null)) : [];
        if (related && wanted.has('clips') && goes.length) {
            let n = 0;
            for (const c of goes.slice(0, 500)) {
                try { await media.deleteClip(c.id); await purge.afterDelete('clip', c.id); n++; } catch { /* one clip that will not go does not stop the rest */ }
            }
            removed.clips = n;
        }
        if (related && wanted.has('pastes') && related.pastes.length) {
            const pastes = require('../pastes-client');
            let n = 0;
            for (const p of related.pastes.slice(0, 200)) {
                try { await pastes.request('DELETE', `/${encodeURIComponent(p.slug)}`, { act: { liveUserId: related.ownerId }, timeoutMs: 8000 }); n++; } catch { /* one that will not go does not stop the rest */ }
            }
            removed.pastes = n;
        }
        if (related && wanted.has('moments') && related.moments && vod.stream_id) {
            try { await db.run('DELETE FROM stream_memories WHERE stream_id = ?', [vod.stream_id]); removed.moments = related.moments; } catch (err) { console.warn('[VOD] could not drop the stream\'s AI moments:', err.message); }
        }
        res.json({ message: 'VOD deleted', removed, deletion });
    } catch (err) {
        mediaErr(res, err, 'Failed to delete VOD');
    }
});

router.post('/:id/publish', requireAuth, async (req, res) => {
    try {
        let vod;
        try { vod = await media.getVod(req.params.id); } catch (err) { return mediaErr(res, err, 'VOD not found'); }
        if (!vod || !await access.canView(req.user, vod)) return vodNotFound(res);
        if (vod.user_id !== req.user.id) return res.status(403).json({ error: 'Not your VOD' });
        await media.updateVod(req.params.id, { visibility: 'public', is_public: 1 });
        res.json({ message: 'VOD published', is_public: true });
    } catch (err) {
        mediaErr(res, err, 'Failed to publish VOD');
    }
});

// The player's file source: the bytes live on openvibe.media, so 302 to Media's playback route by id
// (Media applies the recording's visibility there).
router.get('/:id/file', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Bad VOD id' });
    res.set('Cache-Control', 'private, max-age=0');
    res.redirect(302, media.vodPlaybackUrl(id));
});

// A recording uploaded whole (POST /api/vods/upload, multipart: stream_id and title before the video part). It is never
// held in this process (12-11: up to 2 GB went into memory): the bytes go on to Media in 8 MB pieces as they arrive, each
// appended to the VOD's file in order (Media's /vods/:id/chunks), and the VOD is finished after the last one. A failed or
// cut upload deletes the VOD it started.
const streamedUpload = multer({
    storage: pieceStorage({
        async start({ file, req }) {
            const { stream_id, title } = req.body || {};
            const uStream = stream_id ? await db.getStreamById(parseInt(stream_id, 10)) : null;
            if (uStream && uStream.user_id !== req.user.id && !permissions.can(req.user, 'staff.streams.manage')) {
                throw Object.assign(new Error('Not your stream'), { status: 403 });
            }
            const visibility = uStream
                ? await db.resolveStreamVodVisibility(uStream)
                : ((await db.getChannelByUserId(req.user.id))?.default_vod_visibility || 'public');
            const { id } = await media.createVod({
                title: title || 'Stream Recording',
                stream_id: uStream ? uStream.id : undefined,
                user_id: req.user.id,
                meta: { uploaded: true, visibility },
            });
            req.uploadVodId = id;
            req.uploadType = file.mimetype || 'video/webm';
        },
        async send(piece, { index, file, req }) {
            await media.uploadVodChunk(req.uploadVodId, {
                buffer: piece,
                filename: index ? `piece-${index}.part` : (file.originalname || 'upload.webm'),
                contentType: req.uploadType,
            });
        },
        async end({ req }) {
            await media.finalizeVod(req.uploadVodId);
            return req.uploadVodId;
        },
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 8 },
}).single('video');

router.post('/upload', requireAuth, (req, res) => streamedUpload(req, res, async (err) => {
    if (err) {
        if (req.uploadVodId) await media.deleteVod(req.uploadVodId).catch(() => null);
        if (err.status === 403) return res.status(403).json({ error: err.message });
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `The video is over ${MAX_UPLOAD_MB} MB` });
        return mediaErr(res, err, 'Failed to upload VOD');
    }
    if (!req.file) return res.status(400).json({ error: 'No video file uploaded' });
    const id = req.uploadVodId;
    const vod = await media.getVod(id).catch(() => ({ id, status: 'processing' }));
    res.status(201).json({ vod });
}));

// ══════════════════════════════════════════════════════════════
//  CLIP CREATION (/api/vods/clips — also see media-proxy/clips.js)
// ══════════════════════════════════════════════════════════════

/**
 * An agent stream's recording or live session (Agent streams, docs/agent-streams.md): on a private or unlisted one only
 * its owner clips, here as on POST /api/streams/agent/:id/clips. agentStreamClosedTo asks it of the stream when the
 * request arrives; this asks again of every agent stream behind the session, the recording or the slot right before
 * Media is asked (the reads in between can be slow, and the owner may close the stream meanwhile), with the same
 * missing-VOD answer. A failed read throws (no clip).
 */
async function agentClipRefused(req, res, ids) {
    if (!await require('../agent-streams/service').clipClosedFor(req.user, ids)) return false;
    vodNotFound(res);
    return true;
}

router.post('/clips', requireAuth, clipUpload.single('video'), async (req, res) => {
    try {
        const { vod_id, stream_id, title } = req.body;
        const parsedStreamId = stream_id ? parseInt(stream_id, 10) : null;
        const parsedVodId = vod_id ? parseInt(vod_id, 10) : null;
        const startTime = Number.parseFloat(req.body?.start_time);
        const endTime = Number.parseFloat(req.body?.end_time);
        const streamTime = ['true', '1', true].includes(req.body?.stream_time);   // the studio's clip panel: a live stream's moment
        const isLiveClip = !!req.file || ['true', '1', true].includes(req.body.live) || streamTime;
        const sanitizedTitle = sanitizeClipTitle(title);

        if (accountTooNew(req.user)) return res.status(403).json({ error: 'Your account is too new to create clips. Please wait a minute.' });
        if (overHourlyLimit(req.user.id)) return res.status(429).json({ error: `You've created too many clips this hour (max ${CLIP_MAX_PER_USER_PER_HOUR}). Please try again later.` });
        if (throttled(req, isLiveClip)) {
            return res.status(429).json({ error: `You are clipping too fast. Please wait ${isLiveClip ? 'a few seconds' : '10 seconds'} before making another clip.` });
        }

        // ── Direct clip upload (browser MediaRecorder blob) ──
        // TODO(contract): direct-upload clip blobs are forwarded as multipart `video` to
        // POST /clips — an inherited-behavior extension beyond the documented JSON body.
        if (req.file) {
            const liveStream = parsedStreamId ? await db.getStreamById(parsedStreamId) : null;
            if (await agentStreamClosedTo(req.user, liveStream)) return vodNotFound(res);
            // An uploaded blob is filed under the stream's channel and notifies the streamer, so it has
            // to be a clip of a stream that is actually live right now. Any stream id used to work,
            // which let anyone post arbitrary video onto someone else's clips page.
            if (!liveStream || !liveStream.is_live) {
                return res.status(400).json({ error: 'Clips can only be uploaded from a live stream.' });
            }
            if (!await db.isStreamClipRecordingEnabled(liveStream)) {
                return res.status(403).json({ error: 'Clipping is disabled for this stream.' });
            }
            const fd = new FormData();
            fd.append('stream_id', String(parsedStreamId || ''));
            fd.append('user_id', String(req.user.id));
            if (liveStream) fd.append('channel_user_id', String(liveStream.user_id));
            fd.append('title', defaultClipTitle(sanitizedTitle, liveStream?.title));
            if (Number.isFinite(startTime)) fd.append('start_s', String(startTime));
            if (Number.isFinite(endTime)) fd.append('end_s', String(endTime));
            if (liveStream) fd.append('visibility', await db.resolveStreamClipVisibility(liveStream));
            fd.append('video', new Blob([req.file.buffer], { type: req.file.mimetype || 'video/webm' }), req.file.originalname || 'clip.webm');
            if (await agentClipRefused(req, res, { streamIds: [parsedStreamId] })) return;
            const clip = await media.request('POST', '/clips', { body: fd, timeoutMs: 120000 });
            return await sendMadeClip(req, res, clip, parsedStreamId, sanitizedTitle);
        }

        // ── Stream-time clip (the go-live studio's clip panel): start/end in seconds since the stream started ──
        // A stream whose broadcaster reconnected is recorded in parts, each its own VOD (stream 2795: VODs 6025 and
        // 6026). The panel measures from the stream's start, and used to send those times to the VOD it knew first:
        // "Start time exceeds video duration". The stream's history (streaming/stream-history.js) knows where each
        // part began, so the window goes to the part recording its end, in that part's own time.
        if (!req.file && parsedStreamId && !parsedVodId && streamTime) {
            if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return res.status(400).json({ error: 'start_time and end_time required' });
            if (startTime < 0 || endTime < 0) return res.status(400).json({ error: 'Time values cannot be negative' });
            const maxClipDuration = await db.getSetting('max_clip_duration') || 60;
            if (endTime - startTime < 1) return res.status(400).json({ error: 'Clip must be at least 1 second' });
            if (endTime - startTime > maxClipDuration) return res.status(400).json({ error: `Clips are limited to ${maxClipDuration} seconds` });
            const stream = await db.getStreamById(parsedStreamId);
            if (!stream) return res.status(404).json({ error: 'Stream not found' });
            if (await agentStreamClosedTo(req.user, stream)) return vodNotFound(res);
            if (!await db.isStreamClipRecordingEnabled(stream)) return res.status(403).json({ error: 'Clipping is disabled for this stream.' });
            const place = await clipPlace(stream, startTime, endTime);
            if (!place) return res.status(409).json({ error: 'This stream was not being recorded at that moment, so it cannot be clipped.', no_recording: true });
            let vod;
            try { vod = await media.getVod(place.vodId); } catch (err) { return mediaErr(res, err, 'VOD not found'); }
            if (!vod || !await access.canView(req.user, vod)) return vodNotFound(res);
            const visibility = await db.resolveStreamClipVisibility(stream);
            if (await agentClipRefused(req, res, { streamIds: [stream.id, vod.stream_id], vodIds: [place.vodId], managedStreamIds: [vod.managed_stream_id] })) return;
            const clip = await media.createClip({
                vod_id: place.vodId,
                start_s: place.start,
                end_s: place.end,
                title: defaultClipTitle(sanitizedTitle, stream.title),
                user_id: req.user.id,
                stream_id: stream.id,
                visibility,
            });
            return await sendMadeClip(req, res, clip, stream.id, sanitizedTitle, { vod_id: place.vodId, part: place.part });
        }

        // ── LIVE clip — cut server-side from the stream's active Media recording ──
        if (isLiveClip && parsedStreamId && !parsedVodId) {
            const stream = await db.getStreamById(parsedStreamId);
            if (!stream) return res.status(404).json({ error: 'Stream not found' });
            if (await agentStreamClosedTo(req.user, stream)) return vodNotFound(res);
            if (!await db.isStreamClipRecordingEnabled(stream)) return res.status(403).json({ error: 'Clipping is disabled for this stream.' });
            // A viewer who rewound: the last stretch up to where they are watching, not the live edge.
            const playhead = Number.parseFloat(req.body.playhead);
            if (playheadClips() && Number.isFinite(playhead) && playhead >= 0) return await rewoundClip(req, res, stream, playhead, sanitizedTitle);
            // Rewound, but the player could not tell where ('unknown'): not the live edge in its place.
            if (playheadClips() && req.body.playhead != null && req.body.playhead !== '') {
                return res.status(409).json({ error: 'Where you are watching could not be found. Go back to that moment and clip again.', playhead_unknown: true });
            }
            const rec = recorder.getActiveRecording(parsedStreamId);
            if (!rec || !rec.vodId) {
                let starting = false;
                try {
                    if (stream.is_live) { recorder.reconcileLiveRecordings(); starting = recorder.isActivelyRecording(parsedStreamId); }
                } catch { /* */ }
                return res.status(409).json({
                    error: starting
                        ? 'Recording is starting up — try clipping again in a few seconds.'
                        : 'This stream is not being recorded, so live clips are unavailable.',
                    no_recording: true,
                    recording_starting: starting,
                });
            }
            const maxDur = await db.getSetting('max_clip_duration') || 60;
            let dur = parseFloat(req.body.duration);
            if (!Number.isFinite(dur) || dur < 1) dur = 30;
            dur = Math.min(dur, maxDur);
            const recElapsed = Math.max(0, (Date.now() - (rec.mediaStartedAt || rec.startedAt)) / 1000);
            const safeEdge = Math.max(0, recElapsed - 1.5); // stay inside flushed footage
            let clipEnd = parseFloat(req.body.at);
            if (!Number.isFinite(clipEnd) || clipEnd <= 0) clipEnd = safeEdge;
            clipEnd = Math.min(clipEnd, safeEdge);
            const liveStart = Math.max(0, clipEnd - dur);
            if (clipEnd - liveStart < 1) return res.status(400).json({ error: 'Not enough recorded footage yet — try again in a moment.', no_recording: true });
            // The active recording is clipped only by someone who may see it, as the stream-time and VOD clips are.
            let vod;
            try { vod = await media.getVod(rec.vodId); } catch (err) { return mediaErr(res, err, 'VOD not found'); }
            if (!vod || !await access.canView(req.user, vod)) return vodNotFound(res);
            const visibility = await db.resolveStreamClipVisibility(stream);
            if (await agentClipRefused(req, res, { streamIds: [parsedStreamId], vodIds: [rec.vodId], managedStreamIds: [vod.managed_stream_id] })) return;
            const clip = await media.createClip({
                vod_id: rec.vodId,
                start_s: liveStart,
                end_s: clipEnd,
                title: defaultClipTitle(sanitizedTitle, stream.title),
                user_id: req.user.id,
                stream_id: parsedStreamId,
                visibility,
            });
            return await sendMadeClip(req, res, clip, parsedStreamId, sanitizedTitle);
        }

        // ── VOD clip (server-side cut in Media) ──
        if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return res.status(400).json({ error: 'start_time and end_time required' });
        if (startTime < 0 || endTime < 0) return res.status(400).json({ error: 'Time values cannot be negative' });
        const duration = endTime - startTime;
        const maxClipDuration = await db.getSetting('max_clip_duration') || 60;
        if (duration < 1) return res.status(400).json({ error: 'Clip must be at least 1 second' });
        if (duration > maxClipDuration) return res.status(400).json({ error: `Clips are limited to ${maxClipDuration} seconds` });
        if (!parsedVodId || !Number.isFinite(parsedVodId)) return res.status(400).json({ error: 'Valid vod_id is required for VOD clips' });

        let vod;
        try { vod = await media.getVod(parsedVodId); } catch (err) { return mediaErr(res, err, 'VOD not found'); }
        if (!vod) return res.status(404).json({ error: 'VOD not found or file missing' });
        // Clipping someone else's private VOD: the same answer as a missing one.
        if (!await access.canView(req.user, vod)) return vodNotFound(res);
        // A recording of a stream is that stream's: who may clip it, the clip's visibility and whose clip it is all come
        // from the stream that recorded it. The caller's stream_id used to win, so any other (or a made-up) id clipped a
        // private agent stream's recording past the owner-only rule. It counts only for a VOD with no stream.
        const effStreamId = vod.stream_id || parsedStreamId || null;
        const effStream = effStreamId ? await db.getStreamById(effStreamId) : null;
        if (await agentStreamClosedTo(req.user, effStream)) return vodNotFound(res);
        if (effStream && !await db.isStreamClipRecordingEnabled(effStream)) {
            return res.status(403).json({ error: 'Clipping is disabled for this stream.' });
        }
        // Times in the whole recording: Media places the clip on the recording's first VOD over every part the window
        // covers and takes its visibility as sent. Only a caller who may see each of those VODs, and never more visible
        // than the most hidden (the rewound Clip button's rule, playheadPlace).
        const recordingTime = ['1', 'true', true, 1].includes(req.body && req.body.recording_time);
        let recordingFloor = null;
        let recordingVods = [];
        if (recordingTime && vod.stream_id) {
            let joined;
            try { joined = await joinedRecording(vod.stream_id); } catch (err) { return mediaErr(res, err, 'Media service unavailable'); }
            if (joined && joined.parts.some((p) => p.vod_id === Number(vod.id))) {
                const covered = coveredParts(joined.parts, startTime, endTime);
                if (covered.length) {
                    recordingVods = [joined.rec.vod_id, ...covered.map((p) => p.vod_id)];
                    try { recordingFloor = await recordingScope(req.user, recordingVods); } catch (err) { return mediaErr(res, err, 'Media service unavailable'); }
                    if (!recordingFloor) return vodNotFound(res);
                }
            }
        }
        const visibility = effStream ? await db.resolveStreamClipVisibility(effStream) : 'public';
        if (await agentClipRefused(req, res, { streamIds: [parsedStreamId, vod.stream_id], vodIds: [vod.id, ...recordingVods], managedStreamIds: [vod.managed_stream_id] })) return;
        const clip = await media.createClip({
            vod_id: parsedVodId,
            start_s: startTime,
            end_s: endTime,
            title: defaultClipTitle(sanitizedTitle, effStream?.title || vod.title),
            user_id: req.user.id,
            stream_id: effStreamId || undefined,
            visibility: recordingFloor ? lowerVisibility(visibility, recordingFloor) : visibility,
            // Times in the whole video of a stream recorded in parts (its watch page plays them as one): Media places
            // the clip on the recording, across a join too (docs/recordings.md).
            ...(recordingTime ? { recording_time: 1 } : {}),
        });
        await sendMadeClip(req, res, clip, effStreamId, sanitizedTitle);
    } catch (err) {
        mediaErr(res, err, 'Failed to create clip');
    }
});

/** Rewound-playhead clips (plan 48, MEDIA-04): off unless LIVE_DVR_PLAYHEAD_CLIPS=1; off, the Clip button takes the live edge. */
const playheadClips = () => process.env.LIVE_DVR_PLAYHEAD_CLIPS === '1';

/**
 * A rewound viewer's Clip: the last `duration` seconds up to the playhead (stream seconds), never the live edge it used to
 * take. A window inside one part is that part's clip in its own time. A window that reaches back across a reconnect goes
 * to the stream's joined recording in recording time (Media docs/recordings.md §4), so it crosses the join and stays in
 * the recording's scope. A join Media has not prepared yet is Media's to wait for: it answers a processing clip with
 * `pending: true` and its job, passed on as 202 (sendMadeClip), never a shorter or live clip in its place. Media refusing
 * (409, e.g. a part with no verified copy) stays an error, as on every other way a clip is made.
 */
async function rewoundClip(req, res, stream, playhead, title) {
    const history = require('../streaming/stream-history');
    const maxDur = await db.getSetting('max_clip_duration') || 60;
    let dur = parseFloat(req.body.duration);
    if (!Number.isFinite(dur) || dur < 1) dur = 30;
    dur = Math.min(dur, maxDur);
    const now = history.streamSeconds(stream);
    if (now == null) return res.status(409).json({ error: 'This stream has no start time, so that moment cannot be found.' });
    const end = Math.min(playhead, Math.max(0, now - 1.5));   // never past flushed footage
    const start = Math.max(0, end - dur);
    if (end - start < 1) return res.status(400).json({ error: 'Not enough of the stream before that moment to clip.' });
    const place = await playheadPlace(stream, start, end, req.user);
    if (!place) return res.status(409).json({ error: 'This stream was not being recorded at that moment, so it cannot be clipped.' });
    let vod;
    try { vod = await media.getVod(place.vodId); } catch (err) { return mediaErr(res, err, 'VOD not found'); }
    if (!vod || !await access.canView(req.user, vod)) return vodNotFound(res);
    // On the joined recording Media takes the visibility as sent (it caps only a part's own clip): never more visible
    // than the most hidden part the window covers.
    const visibility = lowerVisibility(await db.resolveStreamClipVisibility(stream), place.visibility || 'public');
    // A closed agent stream is clipped by its owner only, asked again right before Media is (as every other clip way).
    if (await agentClipRefused(req, res, { streamIds: [stream.id, vod.stream_id], vodIds: [place.vodId, ...(place.vodIds || [])], managedStreamIds: [vod.managed_stream_id] })) return;
    const clip = await media.createClip({
        vod_id: place.vodId,
        start_s: place.start,
        end_s: place.end,
        title: defaultClipTitle(title, stream.title),
        user_id: req.user.id,
        stream_id: stream.id,
        visibility,
        ...(place.recording ? { recording_time: 1 } : {}),
    });
    return await sendMadeClip(req, res, clip, stream.id, title,
        { vod_id: place.vodId, part: place.part, playhead: end, ...(place.recording ? { recording_time: true } : {}) });
}

const VISIBILITY_RANK = { private: 0, unlisted: 1, public: 2 };
/** A Media row's visibility (legacy rows: is_public), unknown → private. */
const visibilityOf = (row) => (VISIBILITY_RANK[row && row.visibility] != null ? row.visibility
    : (row && row.is_public && row.is_public !== '0' ? 'public' : 'private'));
/** The more hidden of two visibilities. */
const lowerVisibility = (a, b) => {
    const x = VISIBILITY_RANK[a] != null ? a : 'private';
    const y = VISIBILITY_RANK[b] != null ? b : 'private';
    return VISIBILITY_RANK[x] <= VISIBILITY_RANK[y] ? x : y;
};

/** A Media "not found" (the object is gone): every other failure is Media's, never "none". */
const isMissing = (err) => !!(err && err.name === 'MediaApiError' && err.status === 404);

/**
 * The joined recording may carry a window only when the caller may see every VOD it covers (each part, and the
 * recording's own VOD): a clip over a part they could not open by itself would show its seconds. → the most hidden
 * visibility among them, or null (one hidden from the caller, or gone). Media failing to answer throws: never read as
 * hidden or as none.
 */
async function recordingScope(user, vodIds) {
    const ids = [...new Set(vodIds.map(Number).filter((n) => n > 0))];
    if (!ids.length) return null;
    let floor = 'public';
    for (const id of ids) {
        let vod = null;
        try { vod = await media.getVod(id); } catch (err) { if (isMissing(err)) return null; throw err; }
        if (!vod || !await access.canView(user, vod)) return null;
        floor = lowerVisibility(floor, visibilityOf(vod));
    }
    return floor;
}

/** The parts a window of recording time covers; a part whose place Media did not give counts as covered. */
const coveredParts = (parts, from, to) => parts.filter((p) => !Number.isFinite(p.start_sec) || !Number.isFinite(p.duration_sec)
    || (p.start_sec < to && p.start_sec + p.duration_sec > from));

/** The stream's joined Media recording and its parts, or null when Media has none (404). Any other failure throws. */
async function joinedRecording(streamId) {
    const recordings = require('../streaming/recordings');
    let rec;
    try { rec = await media.getRecording(recordings.keyOf(streamId)); } catch (err) { if (isMissing(err)) return null; throw err; }
    if (!rec || !Array.isArray(rec.parts)) return null;
    return { rec, parts: await recordings.presentParts(rec) };
}

/**
 * Where a rewound window goes: the part holding its end (clipPlace) when the window fits in it; when it began in an
 * earlier part, the stream's joined Media recording in recording time. With no joined recording yet, or a start that
 * fell in the gap between parts, the part alone holds everything recorded in the window. A window that ends at, or less
 * than a second after, a part's start (the part holding its end recorded under a second of it) is still clipped: on the
 * joined recording, else from the part before, which recorded the rest.
 */
async function playheadPlace(stream, start, end, user) {
    let place = await clipPlace(stream, start, end);
    if (place && place.end - place.start >= end - start - 0.15) return place;
    const recordings = require('../streaming/recordings');
    const joined = await joinedRecording(stream.id);
    const rec = joined && joined.rec;
    const parts = joined ? joined.parts : [];
    if (rec && Number(rec.vod_id) > 0 && parts.length >= 2) {
        const from = recordings.toRecordingTime(parts, start);
        const to = recordings.toRecordingTime(parts, end);
        const covered = from != null && to != null ? coveredParts(parts, from, to) : [];
        const vodIds = [rec.vod_id, ...covered.map((p) => p.vod_id)];
        const visibility = to - from >= 1 && covered.length ? await recordingScope(user, vodIds) : null;
        if (visibility) {
            const r = (n) => Math.round(n * 10) / 10;
            return { vodId: Number(rec.vod_id), part: null, start: r(from), end: r(to), recording: true, visibility, vodIds };
        }
    }
    if (!place) {
        // The part holding the end recorded under a second of the window: what the part before it recorded.
        const history = require('../streaming/stream-history');
        const holding = await history.partAt(stream.id, end);
        if (holding && holding.at > start) place = await clipPlace(stream, start, holding.at - 0.001);
    }
    return place;
}

/**
 * The answer to a clip Media took. Media answers 201 with a clip it made at once, and 202 { id, status: 'processing',
 * job_id } with one it still has to make: a cut, or over a recording whose parts are not prepared yet `pending: true`
 * (it waits for them, then makes it: OpenVibe.Media docs/recordings.md §4). Live used to answer 201 { clip } either way,
 * so the clip maker opened a clip that was not there. Now a clip Media still has to make is 202, with `job_id` and
 * `pending` beside it, and the page follows that job (public/js/ov-clip-jobs.js) until the clip is ready or failed.
 * A repeat Media found already made (`deduplicated`) is the same clip: its streamer is not told about it again.
 */
async function sendMadeClip(req, res, clip, streamId, title, extra = {}) {
    noteClip(req.user.id);
    if (!(clip && clip.deduplicated)) await _notifyStreamerOfClip(streamId, req.user, title, clip?.id);
    const jobId = clip && typeof clip.job_id === 'string' && clip.job_id ? clip.job_id : null;
    if (jobId && clip.status === 'processing') return res.status(202).json({ clip, ...extra, job_id: jobId, pending: clip.pending === true });
    return res.status(201).json({ clip, ...extra });
}

/**
 * Where a window of stream time (seconds since the stream started) was recorded: the part recording its end, and the
 * window in that part's own seconds → { vodId, part, start, end }, or null when nothing recorded it. Without a history
 * row (a part started before the history existed) the active recording is measured from its start.
 */
async function clipPlace(stream, startTime, endTime) {
    const history = require('../streaming/stream-history');
    let part = await history.partAt(stream.id, endTime);
    const rec = stream.is_live && recorder.getActiveRecording(stream.id);
    const at = rec?.vodId ? history.streamSeconds(stream, rec.mediaStartedAt || rec.startedAt) : null;
    // An active OpenRestream file may not have durable history yet. A closed part before it cannot
    // take a clip whose end is inside the active file; gaps and earlier windows still use history.
    if (at != null && at <= endTime && (!part || (rec.type === 'external' && part.at <= at && part.end != null && part.end <= at))) {
        part = { vod_id: rec.vodId, part: rec.part || 1, at, end: null };
    }
    if (!part?.vod_id) return null;
    let end = endTime - part.at;
    if (part.end != null) end = Math.min(end, part.end - part.at);
    // A window that begins before its part did (the reconnect's gap): the part's own seconds only, at most as long as asked.
    const start = Math.max(0, end - (endTime - startTime));
    if (end - start < 1) return null;
    return { vodId: part.vod_id, part: part.part, start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 };
}

/**
 * The speech heard while a VOD's stream was live (the timeline rows stamped with this VOD), as transcript segments in
 * the VOD's own time ([{ start, end, text }]); [] when there are none.
 */
/**
 * A VOD that is part of a recording (Media's answer names it): its first part answers for the whole video once Media has
 * joined the parts (`recording.joined`, an `hls_url` over all of them):
 *   - the whole length (`duration_seconds`; the part's own stays in `part_duration_seconds`) and the joined playlist;
 *   - `recording.parts` [{ vod_id, start_sec, duration_sec, gap_before_sec, stream_offset_sec }] for chat replay and links;
 *   - the transcript of every part in the video's time (each part's full pass, else its live captions).
 * Until then, and for every later part, it answers as a part with `recording` naming the whole (`vod_id` of its first
 * part and `start_sec`, where this part starts in it), so a page can send people to the whole video at that second.
 */
/**
 * The picture-in-pictures that were on screen during this VOD (streaming/pip-history.js), each as its stream's public
 * VOD to play over this one (owner, 2026-10-26: "the VODs system should support and handle the PIPs a streamer had
 * configured during that vod"): [{ vod_id, title, username, from, to, offset, x, y, w, muted }]. `from` and `to` are
 * this VOD's seconds (its whole recording's, when it answers for one), `offset` the PIP VOD's second at `from`, so a
 * player shows it while from <= t < to at offset + (t - from). A PIP whose stream has no public recording is left out.
 */
async function pipsForVod(vod, stream) {
    if (!vod.stream_id || !stream) return [];
    const spans = await require('../streaming/pip-history').spansOf(vod.stream_id);
    if (!spans.length) return [];
    const history = require('../streaming/stream-history');
    const recordings = require('../streaming/recordings');
    const hostStart = history.epochMs(stream.started_at);
    if (hostStart == null) return [];
    const whole = vod.recording && vod.recording.joined && Number(vod.recording.vod_id) === Number(vod.id) ? vod.recording.parts : null;
    const hostTime = (sec) => (whole ? recordings.toRecordingTime(whole, sec) : sec - (Number(vod.stream_offset_sec) || 0));
    const duration = Number(vod.duration_seconds) || Infinity;
    const vods = await require('./lookups').publicVodsForStreams(spans.map((sp) => sp.source_stream_id), { budgetMs: 3000 });
    // Each source stream once: when it started, and its stream seconds → its VOD's seconds (whole recording or one part).
    const sources = new Map();
    const sourceOf = async (streamId, sv) => {
        if (sources.has(streamId)) return sources.get(streamId);
        let out = null;
        try {
            const s = await db.getStreamById(streamId);
            const startMs = history.epochMs(s && s.started_at);
            if (startMs != null) {
                if (sv.recording && Number(sv.recording.parts) > 1) {
                    const parts = await recordings.presentParts(await media.getRecording(recordings.keyOf(streamId)));
                    out = { startMs, toVod: (sec) => recordings.toRecordingTime(parts, sec) };
                } else {
                    const part = await history.partForVod(sv.id).catch(() => null);
                    const at = part ? Number(part.at) || 0 : 0;
                    out = { startMs, toVod: (sec) => sec - at };
                }
            }
        } catch { out = null; }
        sources.set(streamId, out);
        return out;
    };
    const round = (n) => Math.round(n * 100) / 100;
    const out = [];
    for (const sp of spans) {
        const sv = vods.get(sp.source_stream_id);
        if (!sv) continue;
        const start = hostTime(sp.at), end = hostTime(sp.end);
        if (start == null || end == null) continue;
        const from = Math.max(0, start), to = Math.min(duration, end);
        if (to - from < 1) continue;
        const src = await sourceOf(sp.source_stream_id, sv);
        const atSource = src && src.toVod((hostStart + sp.at * 1000 - src.startMs) / 1000);
        if (atSource == null) continue;
        out.push({ vod_id: Number(sv.id), title: sp.title || sv.title || null, username: sp.username || sv.username || null,
            from: round(from), to: round(to), offset: round(Math.max(0, atSource + (from - start))),
            x: sp.x, y: sp.y, w: sp.w, muted: sp.muted });
    }
    return out.slice(0, 200);
}

async function presentRecordingShape(vod, opts, { join = true } = {}) {
    const rec = vod.recording;
    if (!rec || !Array.isArray(rec.parts) || rec.parts.length < 2) { delete vod.recording; return null; }
    const recordings = require('../streaming/recordings');
    const parts = await recordings.presentParts(rec, opts);
    const mine = parts.find((p) => p.vod_id === Number(vod.id)) || null;
    const joined = !!rec.hls_url && join;
    const first = Number(rec.vod_id) === Number(vod.id);
    vod.recording = { id: rec.id, vod_id: Number(rec.vod_id), joined, duration_seconds: Math.round(Number(rec.duration_ms) / 1000),
        start_sec: mine ? mine.start_sec : 0, parts };
    if (!first || !joined) return null;
    vod.part_duration_seconds = vod.duration_seconds;
    vod.duration_seconds = vod.recording.duration_seconds;
    vod.duration = vod.recording.duration_seconds;
    vod.hls_url = rec.hls_url;
    if (rec.hls_expires_at) vod.hls_expires_at = rec.hls_expires_at;
    delete vod.part;
    return parts;
}

async function presentRecording(vod, { join = true } = {}) {
    const parts = await presentRecordingShape(vod, undefined, { join });
    if (!parts) return;
    const segs = [];
    let live = false;
    for (const p of parts) {
        let rows = [];
        const mine = Number(p.vod_id) === Number(vod.id);
        const st = mine ? null : await db.getVodAiState(p.vod_id).catch(() => null);
        const own = mine && vod.transcript_source !== 'live' ? vod.ai_transcript_json : (st && st.ai_transcript_json);
        try { rows = own ? JSON.parse(own) : []; } catch { rows = []; }
        // Each part's lines keep their language: a full pass's lines say the one it was registered in; live captions
        // that stand in for an empty pass carry only their own (an unknown one stays unknown, never the pass's).
        let passLang = null;
        if (rows.length) passLang = mine ? captionLang(vod.transcript_lang) : captionLang(st && st.caption_publish_lang);
        else { rows = await liveTranscript(p.vod_id); if (rows.length) live = true; }
        for (const r of rows) {
            if (!r || !String(r.text || '').trim()) continue;
            const seg = { start: Math.round((p.start_sec + Number(r.start || 0)) * 100) / 100, end: r.end == null ? null : Math.round((p.start_sec + Number(r.end)) * 100) / 100, text: String(r.text).trim() };
            const lang = captionLang(r.lang) || passLang;
            if (lang) seg.lang = lang;
            segs.push(seg);
        }
    }
    if (segs.length) {
        vod.ai_transcript_json = JSON.stringify(segs);
        vod.ai_transcript = segs.map((x) => x.text).join(' ');
        if (live) vod.transcript_source = 'live';
        const lang = trackLang(segs);
        if (lang) vod.transcript_lang = lang; else delete vod.transcript_lang;
    }
}

async function liveTranscript(vodId) {
    const rows = (await db.getTimelineByVod(vodId)).filter((r) => r.kind === 'speech' && String(r.text || '').trim());
    if (!rows.length) return [];
    const history = require('../streaming/stream-history');
    const offset = (await history.vodOffsets([vodId])).get(Number(vodId)) || 0;
    return rows.map((r) => {
        const seg = {
            start: history.vodTime(r.start_sec, offset),
            end: r.end_sec == null ? null : history.vodTime(r.end_sec, offset),
            text: String(r.text).trim(),
        };
        // The language the line was heard in, saved with it on the timeline (no tag there is English).
        const lang = speechRowLang(r);
        if (lang) seg.lang = lang;
        return seg;
    });
}

async function _notifyStreamerOfClip(streamId, clipper, title, clipId) {
    try {
        if (!streamId) return;
        const stream = await db.getStreamById(streamId);
        if (!stream || stream.user_id === clipper.id) return;
        const { pushNotification, actorInfo } = require('../utils/notify');
        pushNotification({
            user_id: stream.user_id,
            type: 'CLIP_CREATED',
            title: 'New Clip',
            message: `${clipper.display_name || clipper.username} clipped your stream${title ? `: ${title}` : ''}`,
            url: require('../web/video-url').videoUrl('clip', clipId) || 'https://openvibe.video/',
            ...actorInfo(clipper),
        });
    } catch { /* non-critical */ }
}

router.get('/clips/stream/:streamId', optionalAuth, async (req, res) => {
    try {
        const out = await media.listClips({ stream_id: req.params.streamId });
        res.json({ clips: out?.clips || (Array.isArray(out) ? out : []) });
    } catch (err) {
        mediaErr(res, err, 'Failed to get clips');
    }
});

// The clip editor's Save is POST /api/clips/:id/trim (media-proxy/clips.js). Tabs still running the client that posted
// here are sent there with the method and body kept.
router.post('/clips/:id/trim', requireAuth, (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Clip not found' });
    res.redirect(307, `/api/clips/${req.params.id}/trim`);
});

module.exports = router;
module.exports.isGhostVod = isGhostVod;
module.exports.chunkOpensVod = chunkOpensVod;
module.exports.pipsForVod = pipsForVod;
module.exports.presentRecordingShape = presentRecordingShape;
module.exports.contextRecap = contextRecap;
