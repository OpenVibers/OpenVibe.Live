/**
 * OpenVibe.Live — /api/thumbnails proxy
 *
 * Live-stream thumbnails are Live-local ephemeral files (see live-thumbs.js) and
 * are served straight from disk. VOD/clip thumbnails live in OpenVibe.Media —
 * unknown filenames 302-redirect to MEDIA_PUBLIC_URL/t/<name>, and the generate
 * endpoints delegate to Media's thumbnail API.
 */
'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
// pipeline, never .pipe(res): a viewer who leaves mid-file destroys the response, and .pipe() left the file open for the
// life of the process (36 deleted live thumbnails were still open after 12 h, 2026-10-13).
const { pipeline } = require('stream');
const multer = require('multer');
const db = require('../db/database');
const { can, isStaff } = require('../auth/permissions');
const media = require('../media-client');
const access = require('./access');
const liveThumbs = require('./live-thumbs');
const { requireAuth, optionalAuth } = require('../auth/auth');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

// ── Live stream thumbnail upload (from broadcaster client) ───
router.post('/live/:streamId', requireAuth, upload.single('thumbnail'), async (req, res) => {
    try {
        const streamId = parseInt(req.params.streamId);
        const stream = await db.getStreamById(streamId);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !can(req.user, 'staff.streams.manage')) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        if (!stream.is_live) return res.status(400).json({ error: 'Stream is not live' });
        const imageData = req.file ? req.file.buffer : (req.body && req.body.image);
        if (!imageData) return res.status(400).json({ error: 'No image data provided' });
        const thumbUrl = await liveThumbs.saveLiveThumbnail(streamId, imageData);
        if (thumbUrl) res.json({ thumbnail_url: thumbUrl });
        else res.status(400).json({ error: 'Invalid image data' });
    } catch (err) {
        console.error('[Thumbnails] Live upload error:', err.message);
        res.status(500).json({ error: 'Failed to save thumbnail' });
    }
});

// ── Regenerate VOD / clip thumbnails (delegated to Media) ────
// Some recordings have no picture to take (audio-only browser broadcasts, a file that is gone): Media answers
// 404, and that stays true. Every visitor's page asks again for a missing thumbnail, so the answer is kept for
// an hour and given as 200 with no thumbnail: the page shows its placeholder, with no failed request in the
// console and no new Media job (VODs 5718 and 5721 logged a 500 on every home-page visit, 2026-10-12).
// Media answers 429 when its job queue is full (a backfill can hold the tenant's 50 slots for hours): no picture
// YET, and nothing failed here. That answer is kept for 5 minutes and given as 200 with no thumbnail too; the
// 429 used to reach every visitor's console (the browser check of release 977747d7, 2026-10-12).
const NO_PICTURE_MS = 60 * 60 * 1000;
const MEDIA_BUSY_MS = 5 * 60 * 1000;
// An audio-only recording (Media's 404 media.no_video) will never have a picture: asked again once a day, not hourly
// (VODs 5703, 5725 and 5770 cost Media a job an hour each on 2026-10-17).
const NO_VIDEO_MS = 24 * 60 * 60 * 1000;
const noPicture = new Map();   // `${kind}:${id}` → until (ms), oldest first
function noPictureKnown(key) {
    const until = noPicture.get(key);
    if (!until) return false;
    if (until > Date.now()) return true;
    noPicture.delete(key);
    return false;
}
function rememberNoPicture(key, ms = NO_PICTURE_MS) {
    if (noPicture.size >= 5000) noPicture.delete(noPicture.keys().next().value);
    noPicture.set(key, Date.now() + ms);
}
// Media's job failing again and again for the same recording (a file ffmpeg cannot draw a frame from) is not going to
// change in five minutes: each failure doubles the wait, from 5 minutes up to a day, and a picture resets it (VOD 1803
// failed 32 times in three hours on 2026-11-02, one Media job each).
const failures = new Map();   // `${kind}:${id}` → failures in a row
function failedAgain(key) {
    const n = Math.min((failures.get(key) || 0) + 1, 12);
    if (failures.size >= 5000 && !failures.has(key)) failures.delete(failures.keys().next().value);
    failures.set(key, n);
    return Math.min(MEDIA_BUSY_MS * 2 ** (n - 1), NO_VIDEO_MS);
}

async function generateFor(kind, id, req, res) {
    try {
        const meta = kind === 'vod' ? await media.getVod(id) : await media.getClip(id);
        const notFound = () => res.status(404).json({ error: `${kind === 'vod' ? 'VOD' : 'Clip'} not found` });
        // A private item is missing to anyone who may not see it (a 403 would confirm it exists).
        if (!meta || !await access.canView(req.user, meta)) return notFound();
        const canManage = !!req.user && (meta.user_id === req.user.id || can(req.user, 'staff.streams.manage'));
        const isPublic = meta.visibility ? meta.visibility === 'public' : !!meta.is_public;
        if (!canManage && !isPublic) return res.status(403).json({ error: `Not your ${kind}` });
        const key = `${kind}:${Number(id)}`;
        if (noPictureKnown(key)) return res.json({ thumbnail_url: null });
        // A recording still being written has no finished file to draw from: Media's job fails (a 500 every 5 minutes
        // for VOD 5833 while it recorded, 2026-10-18). No picture yet; Media makes one when the recording finalizes.
        if (kind === 'vod' && (meta.is_recording || meta.status === 'recording')) {
            rememberNoPicture(key, MEDIA_BUSY_MS);
            return res.json({ thumbnail_url: null });
        }
        let out;
        try { out = await media.generateThumbnail(kind, id); } catch (err) {
            // Media's job failing (5xx) is Media's to fix, not this visitor's error: no picture for now, asked
            // again after a while (clip 455's job failed on every /@goosely visit until Media#136, 2026-10-17).
            const failed = err && err.name === 'MediaApiError' && err.status >= 500;
            if (!(err && err.name === 'MediaApiError' && (err.status === 404 || err.status === 429 || failed))) throw err;
            if (failed) console.warn(`[Thumbnails] Media's thumbnail job failed for ${key}: ${err.status}${err.body && err.body.job_id ? ` (${err.body.job_id})` : ''}`);
            // No video (audio only) and no file (gone for good: Media's media.unavailable, or its words before it named the
            // code) will not change within the hour: asked again once a day (one recording whose file was gone cost Media
            // 172 jobs in a week, one an hour, 2026-12-06).
            const body = (err.status === 404 && err.body) || {};
            const noVideo = body.code === 'media.no_video' || body.code === 'media.unavailable' || body.error === 'Media file unavailable';
            rememberNoPicture(key, noVideo ? NO_VIDEO_MS : err.status === 404 ? NO_PICTURE_MS : failed ? failedAgain(key) : MEDIA_BUSY_MS);
            return res.json({ thumbnail_url: null });
        }
        const url = media.publicUrl(out?.url || meta.thumbnail_url);
        if (url) { failures.delete(key); return res.json({ thumbnail_url: url }); }
        // Media is still working on it (202 with its job): no picture yet, nothing failed.
        if (out && out.job) return res.status(202).json({ thumbnail_url: null });
        // Media answered with neither a picture nor a job (a recording it cannot draw a frame from yet): no picture,
        // which is not this visitor's error. Asked again after a while, never a 500 in every visitor's console
        // (the browser check of release 35d02c6b, 2026-10-17, clip 455 on /@goosely).
        console.warn(`[Thumbnails] Media gave no thumbnail and no job for ${key}`);
        rememberNoPicture(key, MEDIA_BUSY_MS);
        res.json({ thumbnail_url: null });
    } catch (err) {
        if (err && err.name === 'MediaApiError' && err.status) return res.status(err.status).json(err.body || { error: err.message });
        res.status(502).json({ error: 'Media service unavailable' });
    }
}
router.post('/generate/vod/:id', optionalAuth, async (req, res) => await generateFor('vod', req.params.id, req, res));
router.post('/generate/clip/:id', optionalAuth, async (req, res) => await generateFor('clip', req.params.id, req, res));
// GET variants: image URLs that name a recording (AI moment pastes, <img> fallbacks) point here and
// 302 to its CURRENT thumbnail (file names change on regeneration). Never for a private recording, or the
// redirect would hand its thumbnail URL to anyone who guesses the id.
function _generateRedirect(kind) {
    return async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Bad id' });
        let meta = null;
        try { meta = kind === 'vod' ? await media.getVod(id) : await media.getClip(id); } catch (err) {
            if (!(err && err.status === 404)) return res.status(502).json({ error: 'Media service unavailable' });
        }
        const visibility = meta && (meta.visibility || (Number(meta.is_public) ? 'public' : 'private'));
        const url = meta && visibility !== 'private' && media.publicUrl(meta.thumbnail_url);
        if (!url) return res.status(404).json({ error: 'No thumbnail' });
        res.set('Cache-Control', 'public, max-age=300');
        res.redirect(302, url);
    };
}
router.get('/generate/vod/:id', _generateRedirect('vod'));
router.get('/generate/clip/:id', _generateRedirect('clip'));

// ── Who may see a stream's pictures ──────────────────────────
// A stream's number counts up, so its pictures (stream-<id>-live.jpg, first-<id>.jpg, stream-<id>-<ts>.jpg) are shown
// by that number only for a stream anyone may find: not an unlisted one (its slot's switch, or kept when the slot went),
// and not an agent slot's whose agent_streams.visibility is not 'public' (no row reads as private). Its streamer and
// staff still see them, never cached. → 'public' | 'own' (not public, this reader's) | null (missing to this reader).
// A failed lookup throws: the caller answers no picture, never the picture. `seen.live`: the stream is live now, so its
// pictures may still be held (server/ai/live-picture-check.js looks only at live streams).
async function pictureAccess(req, streamId, seen = {}) {
    const s = await db.getStreamPictureGate(streamId);
    if (!s) return null;
    seen.live = Number(s.is_live) === 1;
    // A stream whose recording was deleted keeps no picture for strangers either (the owner, 12-28).
    const deleted = !!s.replay_removed_at && Number(s.is_live) !== 1;
    if (db.picturePublic(s) && !deleted) return 'public';
    // Signed in only when it matters: optionalAuth reads the request and always calls next().
    if (!req.user) await new Promise((resolve) => optionalAuth(req, {}, resolve));
    const u = req.user;
    // A minor_sexual preview is blocked even for its streamer (server/ai/explicit.js); staff still see it.
    if (u && (isStaff(u) || (Number(u.id) === Number(s.user_id) && s.preview_hold !== 'minor_sexual'))) return 'own';
    return null;
}
/** The stream a picture's file name belongs to, or null (first-<id>.jpg, stream-<id>-live.jpg, stream-<id>-<ts>.<ext>). */
function pictureStreamId(filename) {
    const m = /^first-(\d{1,12})\.jpg$/.exec(filename) || /^stream-(\d{1,12})-/.exec(filename);
    const id = m ? Number(m[1]) : 0;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// `cache` is the route's rule (pictureAccess above): a picture that is not public is never cached, live cover or not.
async function liveFrameOnly(filename, res, cache) {
    res.set('Cache-Control', cache('no-cache'));
    const named = /^stream-(\d{1,12})-\d+\.jpg$/.exec(filename);
    if (!named) return res.status(404).json({ error: 'No live frame' });
    const id = Number(named[1]);
    try {
        const stream = await db.getStreamById(id);
        if (!stream || !Number(stream.is_live)) return res.status(404).json({ error: 'Not live' });
        const current = await liveThumbs.getStreamThumbnailState(id);
        const own = new RegExp(`^/api/thumbnails/stream-${id}-\\d+\\.jpg$`);
        if (!current.exists || !own.test(current.thumbUrl || '')) return res.status(404).json({ error: 'No live frame' });
        if (path.basename(current.thumbUrl) !== filename) return res.redirect(302, `${current.thumbUrl}?live=1`);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(current.filePath).size, 'Cache-Control': cache('private, max-age=30') });
        return pipeline(fs.createReadStream(current.filePath), res, () => {});
    } catch {
        return res.status(404).json({ error: 'No live frame' });
    }
}

// ── Serve a thumbnail ────────────────────────────────────────
// Live thumbnails come from local disk; everything else 302s to openvibe.media.
router.get('/:filename', async (req, res) => {
    const filename = path.basename(req.params.filename);
    const sid = pictureStreamId(filename);
    let access = 'public';
    const seen = { live: false };
    if (sid) {
        try { access = await pictureAccess(req, sid, seen); } catch (err) {
            console.warn(`[Thumbnails] Could not tell who may see stream ${sid}'s picture: ${err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({ error: 'Try again' });
        }
        if (!access) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No thumbnail' }); }
    } else if (filename.startsWith('stream-') || filename.startsWith('first-')) {
        res.set('Cache-Control', 'no-cache');
        return res.status(404).json({ error: 'No live thumbnail' });
    }
    // A picture that is not public is this reader's alone: no cache keeps it.
    const cache = (value) => (access === 'public' ? value : 'private, no-store');
    // Checked again after a slow wait (Media, up to 1.5 s): made private or unlisted meanwhile, no picture.
    const stillShown = async () => { try { return !!await pictureAccess(req, sid); } catch { return false; } };
    // ?live=1: a live cover (the Kick card's fallback, server/social/preview.js kickFallbackThumbnail) asks for the
    // stream's live frame and nothing else (review, 12-21). It is served while the stream is live, an older name
    // follows the rotation to the current frame, and everything else is a 404 the card handles: never the recording's
    // or the owner's picture the plain name falls back to below, which would turn an ended live cover into an archive.
    // It runs after the access gate above, so an unlisted or non-public agent stream's frame is its streamer's and staff's only.
    if (req.query.live === '1') return await liveFrameOnly(filename, res, cache);
    // stream-<id>-live.jpg: whatever that stream's live thumbnail is now (each capture gets a new
    // file name). The broadcaster's RTMP/JSMPEG preview polls it (public/js/broadcast.js
    // startRtmpPreview). Never cached; 404 when there is none, so the preview stays hidden rather
    // than showing the 1×1 placeholder.
    const alias = /^stream-(\d+)-live\.jpg$/.exec(filename);
    if (alias) {
        const current = await liveThumbs.getStreamThumbnailState(Number(alias[1]));
        if (current.exists) {
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(current.filePath).size, 'Cache-Control': cache('no-cache') });
            return pipeline(fs.createReadStream(current.filePath), res, () => {});
        }
        res.set('Cache-Control', cache('no-cache'));
        // The fallback frame for a WebRTC stream is a Media thumbnail URL (server/index.js).
        if (/^https:\/\//.test(current.thumbUrl || '')) return res.redirect(302, current.thumbUrl);
        return res.status(404).json({ error: 'No live thumbnail' });
    }
    // first-<id>.jpg (12-16): the stream's first frame, kept 30 days (live-thumbs.js keepFirstThumb), for the feed's card of
    // an ended stream. Not kept (a stream from before, or no frame yet): the stream's frame now, else its recording's
    // picture; else a 404 that is not cached, so the card shows the site's art and asks again later.
    const first = /^first-(\d{1,12})\.jpg$/.exec(filename);
    if (first) {
        const id = Number(first[1]);
        const file = liveThumbs.firstThumbPath(id);
        if (fs.existsSync(file)) {
            // 10 minutes once the stream ended: it goes when the recording is deleted. While it is live its picture may be
            // held (preview_hold), and a cache must not keep showing it for long after: 30 s, as a live frame.
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': cache(seen.live ? 'public, max-age=30' : 'public, max-age=600') });
            return pipeline(fs.createReadStream(file), res, () => {});
        }
        res.set('Cache-Control', cache('no-cache'));
        try {
            const current = await liveThumbs.getStreamThumbnailState(id);
            if (current.exists) return res.redirect(302, current.thumbUrl);
        } catch { /* the recording, below */ }
        try {
            const vod = (await require('./lookups').publicVodsForStreams([id], { budgetMs: 1500 })).get(id);
            const pic = vod && vod.thumbnail_url ? media.publicUrl(vod.thumbnail_url) : null;
            if (/^https:\/\//.test(pic || '') && await stillShown()) return res.redirect(302, pic);
        } catch { /* Media slow or down */ }
        return res.status(404).json({ error: 'No first frame yet' });
    }
    const localPath = path.join(liveThumbs.THUMB_DIR, filename);
    if (sid && fs.existsSync(localPath)) {
        const stat = fs.statSync(localPath);
        res.writeHead(200, {
            'Content-Type': filename.endsWith('.png') ? 'image/png' : 'image/jpeg',
            'Content-Length': stat.size,
            'Cache-Control': cache('public, max-age=30'),
        });
        return pipeline(fs.createReadStream(localPath), res, () => {});
    }
    const named = /^stream-(\d+)-\d+\.(?:jpg|png)$/.exec(filename);
    if (named || filename.startsWith('stream-')) {
        res.set('Cache-Control', cache('no-cache'));
        // A live thumbnail is replaced every ~2 minutes and the old file deleted at once (live-thumbs.js _replaceThumb),
        // but pages still name it: the network home, which keeps its list for a minute and is cached in browsers, share
        // cards, a channel list loaded a minute ago. The old name answers with the stream's current frame.
        if (named) {
            const current = await liveThumbs.getStreamThumbnailState(Number(named[1]));
            if (current.exists && path.basename(current.thumbUrl) !== filename) return res.redirect(302, current.thumbUrl);
            if (/^https:\/\//.test(current.thumbUrl || '')) return res.redirect(302, current.thumbUrl);
            // An ended stream with a public recording: its recording's picture (11-28: the chat page's go-live cards and
            // other kept lists named thumbnails of streams long over, so every visit fetched four 404s and Run's page
            // check failed /chat). Media is asked once per stream every five minutes (lookups.publicVodsForStreams).
            let recordingPic = null;
            try {
                const vod = (await require('./lookups').publicVodsForStreams([Number(named[1])], { budgetMs: 1500 })).get(Number(named[1]));
                recordingPic = vod && vod.thumbnail_url ? media.publicUrl(vod.thumbnail_url) : null;
            } catch { /* Media slow or down: the page's own fallback, as below */ }
            if (!await stillShown()) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No thumbnail' }); }
            if (/^https:\/\//.test(recordingPic || '')) { res.set('Cache-Control', cache('public, max-age=300')); return res.redirect(302, recordingPic); }
            // An ended stream with no recording to show (its streamer deleted it, or none was made): the streamer's own
            // picture, which is what the page's fallback would draw, without a 404 in every visitor's console (11-28:
            // stream 3083 kept Run's /chat check failing after #1052). A live stream with no frame yet keeps the 404.
            try {
                const s = await db.getStreamById(Number(named[1]));
                if (s && !s.is_live) {
                    const u = await db.getUserById(s.user_id);
                    const pic = u && u.avatar_url;
                    if (/^https:\/\//.test(pic || '')) { res.set('Cache-Control', cache('public, max-age=300')); return res.redirect(302, pic); }
                }
            } catch { /* the page's own fallback, as below */ }
        }
        // No frame at all: a 404, so the page's own fallback shows (the streamer's avatar on openvibe.network, Live's
        // handleThumbnailError). Until 2026-10-22 this was a 1×1 pixel answered 200, which every card drew as an empty
        // box ("these thumbnails are broken").
        return res.status(404).json({ error: 'No live thumbnail' });
    }
    // TODO(contract): legacy /api/thumbnails/<file> names map onto Media's /t/<file>
    // (Media inherits the same vod-/clip-/moment- thumbnail naming).
    res.set('Cache-Control', 'public, max-age=300');
    res.redirect(302, media.thumbUrl(filename));
});

module.exports = router;
module.exports._failedAgain = failedAgain;   // for test/thumbnail-backoff.test.js
