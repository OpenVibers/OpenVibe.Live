/**
 * /api/recap — the after-show report (server/recap/recap.js).
 *   GET  /:streamId              the recap (built on first view if the stream is over and long enough)
 *   GET  /channel/:username      latest recaps for a channel
 *   POST /:streamId/regenerate   owner / admin: rebuild it (fresh AI write-up)
 */
'use strict';
const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { can } = require('../auth/permissions');
const recap = require('./recap');
const dailyReel = require('./daily-reel');
const { requireAuth, optionalAuth } = require('../auth/auth');

// An after-show report follows its stream's Rundown audience (RUNDOWN-CONTROLS design 2026-11-06): the stricter of the
// episode's own setting and its recording's. Everyone and Anyone with the link read it; Specific people and Only me are
// for those people and the streamer; a list never shows a report its reader may not open.
const visibility = require('../rundown/visibility');
const sharing = require('../rundown/sharing');
async function readerOf(req) {
    if (!req.user || !req.user.id) return { userId: null, subject: null };
    let subject = null;
    try { subject = await require('../auth/identity-sync').subjectOf(req.user.id); } catch { subject = null; }
    return { userId: Number(req.user.id), subject };
}
async function mayRead(streamId, ownerUserId, reader) {
    const eff = await visibility.effective(streamId);
    return { ok: sharing.maySee(eff, { ownerUserId, viewer: reader }), eff };
}

async function channelUserFor(req) {
    const handles = require('../auth/usernames');
    const subject = req.params.subject_id;
    const user = subject ? await handles.bySubject(subject)
        : process.env.LIVE_NETWORK_HANDLES === '1' ? await handles.activeUser(req.params.username)
        : await db.get('SELECT id, username FROM users WHERE lower(username) = lower(?)', [String(req.params.username || '')]);
    return { user, subject };
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const freshRead = { headers: { 'x-ov-fresh-read': '1' } };
function withdrawn(item) {
    return !item || typeof item !== 'object'
        || item.deleted_at != null || item.removed_at != null || item.withdrawn_at != null
        || item.is_deleted === true || item.is_deleted === 1 || item.deleted === true
        || item.withdrawn === true || item.removed === true;
}
function publicMedia(item) {
    if (withdrawn(item)) return false;
    if (item.status != null && item.status !== 'ready') return false;
    const vis = item.visibility, aud = item.audience;
    if (vis != null && vis !== 'public') return false;
    if (aud != null && aud !== 'public') return false;
    if (item.is_public != null && item.is_public !== true && Number(item.is_public) !== 1) return false;
    return vis != null || aud != null || item.is_public != null;
}
function publicClip(item) {
    if (!publicMedia(item)) return false;
    if (item.vod_id == null || !Number.isSafeInteger(Number(item.vod_id)) || Number(item.vod_id) <= 0) return false;
    return true;
}
function publicVod(item) {
    if (!publicMedia(item)) return false;
    return !item.is_recording;
}
function linkedToStream(item, streamId) {
    if (!item || typeof item !== 'object' || !hasOwn(item, 'stream_id')) return false;
    return Number(item.stream_id) === Number(streamId);
}
function clipViewCount(current, stored) {
    if (current && current.counts && typeof current.counts === 'object' && current.counts.views != null) {
        const n = Number(current.counts.views);
        if (Number.isFinite(n)) return Math.max(0, n);
    }
    if (current && current.view_count != null && Number.isFinite(Number(current.view_count))) return Math.max(0, Number(current.view_count));
    return Math.max(0, Number(stored && stored.view_count) || 0);
}
function clipStartTime(current, stored) {
    for (const obj of [current, stored]) {
        if (!obj) continue;
        for (const key of ['start_time', 'start_s', 'start_seconds', 'start_sec']) {
            if (obj[key] == null) continue;
            const n = Number(obj[key]);
            if (Number.isFinite(n)) return n;
        }
    }
    return 0;
}
function streamStartSec(cur, stored, recording) {
    const sec = clipStartTime(cur, stored);
    if (!recording || !Array.isArray(recording.parts)) return sec;
    const parts = recording.parts;
    const tMs = sec * 1000;
    const own = parts.find((p) => p && Number(p.vod_id) === Number(cur && cur.vod_id));
    if (cur && (cur.recording_id || cur.time_base === 'recording')) {
        const at = parts.find((p) => p && tMs >= Number(p.start_ms || 0) && tMs < Number(p.start_ms || 0) + Number(p.duration_ms || 0));
        const part = at || own;
        if (part && part.stream_offset_ms != null) return (Number(part.stream_offset_ms) + (tMs - Number(part.start_ms || 0))) / 1000;
    } else if (own && own.stream_offset_ms != null) return (Number(own.stream_offset_ms) + tMs) / 1000;
    return sec;
}

const DEADLINE_MS = 5000;
const MEDIA_CONCURRENCY = 12;
function mediaReader(media) {
    const clipCache = new Map(), vodCache = new Map(), recCache = new Map();
    const deadlineAt = Date.now() + DEADLINE_MS;
    const queue = []; let active = 0;
    const next = () => { while (active < MEDIA_CONCURRENCY && queue.length) { active++; const job = queue.shift(); job(); } };
    const slot = (fn) => new Promise((resolve) => {
        const run = async () => {
            const left = deadlineAt - Date.now();
            if (left <= 0) { active--; resolve(null); next(); return; }
            let timer;
            try {
                const out = await Promise.race([
                    Promise.resolve().then(fn).catch(() => null),
                    new Promise((ok) => { timer = setTimeout(() => ok(null), left); }),
                ]);
                resolve(out);
            } finally { clearTimeout(timer); active--; next(); }
        };
        if (active < MEDIA_CONCURRENCY) { active++; run(); } else queue.push(run);
    });
    const cached = (map, fn) => (id) => {
        const key = String(id);
        if (!map.has(key)) map.set(key, slot(() => fn(id)));
        return map.get(key);
    };
    return {
        clip: cached(clipCache, (id) => media.getClip(id, freshRead)),
        vod: cached(vodCache, (id) => media.getVod(id, freshRead)),
        recording: cached(recCache, (streamId) => (typeof media.getRecording === 'function' ? media.getRecording(`stream:${streamId}`, freshRead) : null)),
    };
}

router.get('/channel/by-subject/:subject_id/daily/:day', optionalAuth, dailyRecapReel);
router.get('/channel/:username/daily/:day', optionalAuth, dailyRecapReel);
async function dailyRecapReel(req, res) {
    try {
        const bounds = dailyReel.utcDayBounds(req.params.day);
        if (!bounds) return res.status(400).json({ error: 'Invalid UTC day (YYYY-MM-DD expected)' });
        const { user, subject } = await channelUserFor(req);
        if (!user) return res.status(404).json({ error: 'Channel not found' });
        const strict = Boolean(subject) || process.env.LIVE_NETWORK_HANDLES === '1';
        const reader = await readerOf(req);
        const verified = await require('../auth/identity-sync').subjectOf(user.id);
        if (subject && verified !== subject) return res.status(404).json({ error: 'Channel not found' });
        const sqlTs = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
        const rows = await db.all(`SELECT r.stream_id, r.json, s.title AS stream_title, s.started_at AS stream_started_at
            FROM stream_recaps r JOIN streams s ON s.id = r.stream_id
            WHERE r.user_id = ? AND s.started_at >= ? AND s.started_at < ? ORDER BY s.started_at ASC, r.stream_id ASC LIMIT 200`,
            [user.id, sqlTs(bounds.startMs), sqlTs(bounds.endMs)]);
        const media = require('../media-client');
        const readerMedia = mediaReader(media);
        const currentClip = readerMedia.clip, currentVod = readerMedia.vod, currentRecording = readerMedia.recording;
        const owner = reader.userId != null && reader.userId === Number(user.id);
        const recaps = [];
        const rowJobs = (rows || []).map(async (row) => {
            let parsed = null; try { parsed = JSON.parse(row.json); } catch { parsed = null; }
            if (!parsed) return null;
            const streamId = Number(row.stream_id);
            if (!Number.isSafeInteger(streamId) || streamId <= 0) return null;
            const eff = await visibility.effective(streamId);
            if (!eff || eff.vod !== 'public' || !(eff.audience === 'public' || owner)) return null;
            const reportVod = parsed.vod;
            const reportVodIds = [];
            if (reportVod != null) {
                const id = Number(reportVod.id);
                if (!Number.isSafeInteger(id) || id <= 0) return null;
                reportVodIds.push(id);
            } else {
                const vodId = await visibility.vodIdFor(streamId);
                if (vodId) reportVodIds.push(vodId);
            }
            const checkedVods = await Promise.all(reportVodIds.map(currentVod));
            if (checkedVods.some((vod) => !publicVod(vod) || !linkedToStream(vod, streamId))) return null;
            const storedClips = (Array.isArray(parsed.clips) ? parsed.clips : []).filter((c) => c && c.id != null && !(c.is_public === false || c.is_public === 0 || c.visibility === 'private'));
            const curClips = await Promise.all(storedClips.map((c) => currentClip(c.id)));
            const curVods = await Promise.all(curClips.map((cur) => (cur && cur.vod_id != null ? currentVod(cur.vod_id) : Promise.resolve(null))));
            const needsRecording = curClips.some((cur) => cur && (cur.recording_id || cur.time_base === 'recording'));
            const recording = needsRecording ? await currentRecording(streamId) : null;
            const out = [];
            for (let i = 0; i < storedClips.length; i++) {
                const stored = storedClips[i], cur = curClips[i];
                if (!cur || !publicClip(cur) || !linkedToStream(cur, streamId)) continue;
                const vod = curVods[i];
                if (cur.vod_id != null && (!publicVod(vod) || !linkedToStream(vod, streamId))) continue;
                const rawDuration = cur.duration_seconds != null ? cur.duration_seconds
                    : cur.duration != null ? cur.duration : stored.duration_seconds;
                const thumb = hasOwn(cur, 'thumbnail_url')
                    ? (cur.thumbnail_url == null ? null : (typeof media.publicUrl === 'function' ? media.publicUrl(cur.thumbnail_url) : cur.thumbnail_url))
                    : (stored.thumbnail_url || null);
                out.push({
                    ...stored,
                    id: cur.id != null ? cur.id : stored.id,
                    stream_id: streamId,
                    title: cur.title || stored.title || 'Clip',
                    thumbnail_url: thumb,
                    duration_seconds: rawDuration,
                    view_count: clipViewCount(cur, stored),
                    start_time: streamStartSec(cur, stored, recording),
                    visibility: 'public', is_public: 1, status: 'ready',
                });
            }
            if (!out.length) return null;
        const stream = {
                ...(parsed.stream || {}),
                id: streamId,
                title: row.stream_title || (parsed.stream && parsed.stream.title) || 'Untitled stream',
                started_at: row.stream_started_at || (parsed.stream && parsed.stream.started_at),
            };
            return { ...parsed, stream, clips: out };
        });
        for (const r of await Promise.all(rowJobs)) if (r) recaps.push(r);
        const reel = dailyReel.buildDailyReel(recaps, bounds.day);
        res.set('Cache-Control', 'private, no-store');
        return res.json({ day: bounds.day, username: user.username, ...(verified ? { subject_id: verified } : {}), reel });
    } catch (err) {
        console.error('[Recap daily] ', err.message);
        return res.status(500).json({ error: 'Failed to build the daily recap reel' });
    }
}

router.get('/channel/by-subject/:subject_id', optionalAuth, channelRecap);
router.get('/channel/:username', optionalAuth, channelRecap);
async function channelRecap(req, res) {
    const subject = req.params.subject_id;
    const strict = Boolean(subject) || process.env.LIVE_NETWORK_HANDLES === '1';
    if (strict) res.set('Cache-Control', 'private, no-store');
    const { user } = await channelUserFor(req);
    if (!user) return res.status(404).json({ error: 'Channel not found' });
    const reader = await readerOf(req);
    const all = await recap.listRecaps(user.id, Math.min(12, parseInt(req.query.limit || '6', 10) || 6));
    // A list shows Everyone reports only, plus the streamer's own.
    const shown = [];
    for (const r of all) {
        const eff = await visibility.effective(r.stream_id);
        if (eff.audience === 'public' || (reader.userId != null && reader.userId === Number(user.id))) shown.push(r);
    }
    const verified = await require('../auth/identity-sync').subjectOf(user.id);
    if (subject && verified !== subject) return res.status(404).json({ error: 'Channel not found' });
    res.set('Cache-Control', strict || reader.userId ? 'private, no-store' : 'public, max-age=60');
    res.json({ recaps: shown, ...(verified ? { subject_id: verified, username: user.username } : {}) });
}

router.get('/:streamId', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(String(req.params.streamId))) return res.status(404).json({ error: 'Not found' });
        const id = parseInt(req.params.streamId, 10);
        const stream = await db.getStreamById(id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.is_live) return res.status(409).json({ error: 'Still live — the report comes after the stream ends', live: true });
        const reader = await readerOf(req);
        const gate = await mayRead(id, stream.user_id, reader);
        if (!gate.ok) return res.status(404).json({ error: 'No report for this stream' });
        let r = await recap.getRecap(id);
        if (!r) {
            const dur = Number(stream.duration_seconds) || 0;
            if (dur && dur < recap.MIN_DURATION_SEC) return res.status(404).json({ error: 'Too short for a report', min_seconds: recap.MIN_DURATION_SEC });
            r = await recap.buildRecap(id);
        }
        if (!r) return res.status(404).json({ error: 'No report for this stream' });
        res.set('Cache-Control', gate.eff.audience === 'public' ? 'public, max-age=120' : 'private, no-store');
        const more = [];
        for (const x of (await recap.listRecaps(r.streamer.id, 6)).filter((y) => y.stream_id !== id)) {
            if ((await visibility.effective(x.stream_id)).audience === 'public') more.push(x);
        }
        res.json({ recap: r, more });
    } catch (err) {
        console.error('[Recap] route:', err.message);
        res.status(500).json({ error: 'Failed to build the report' });
    }
});

router.post('/:streamId/regenerate', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.streamId, 10);
        const stream = await db.getStreamById(id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !can(req.user, 'staff.streams.manage')) return res.status(403).json({ error: 'Not your stream' });
        const r = await recap.buildRecap(id);
        if (!r) return res.status(409).json({ error: 'Stream is live or has no data yet' });
        res.json({ recap: r });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
