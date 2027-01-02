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
async function recordingPartsFor(recording, streamId, vodMap) {
    if (!recording || typeof recording !== 'object' || !Array.isArray(recording.parts) || !recording.parts.length) return null;
    if (recording.key != null && recording.key !== `stream:${streamId}`) return null;
    const rows = recording.parts;
    const seen = new Set();
    let prevStart = -Infinity;
    for (const p of rows) {
        const vid = Number(p && p.vod_id);
        const startMs = Number(p && p.start_ms);
        const durMs = Number(p && p.duration_ms);
        if (!Number.isSafeInteger(vid) || vid <= 0 || seen.has(vid) || !Number.isFinite(startMs) || !Number.isFinite(durMs)
            || startMs < 0 || durMs <= 0 || startMs < prevStart) return null;
        seen.add(vid);
        prevStart = startMs;
        const row = vodMap.get(vid);
        if (!publicVod(row) || !linkedToStream(row, streamId)) return null;
    }
    let presented;
    try { presented = await require('../streaming/recordings').presentParts(recording); } catch { presented = null; }
    if (!Array.isArray(presented) || presented.length !== rows.length) return null;
    const parts = [];
    for (let i = 0; i < rows.length; i++) {
        const pt = presented[i];
        const start = Number(pt && pt.start_sec), dur = Number(pt && pt.duration_sec);
        const off = pt && pt.stream_offset_sec != null ? Number(pt.stream_offset_sec) : null;
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(dur) || dur <= 0 || off == null || !Number.isFinite(off) || off < 0) return null;
        parts.push({ vod_id: Number(rows[i].vod_id), start_sec: start, duration_sec: dur, stream_offset_sec: off });
    }
    return { id: recording.id != null ? String(recording.id) : null, parts };
}
function streamStartSec(cur, stored, timing) {
    const sec = clipStartTime(cur, stored);
    if (!Number.isFinite(sec) || sec < 0) return null;
    const joined = Boolean(cur && (cur.recording_id || cur.time_base === 'recording'));
    if (joined) {
        if (!timing || !Array.isArray(timing.parts) || !timing.parts.length) return null;
        if (timing.id != null && cur.recording_id != null && String(cur.recording_id) !== timing.id) return null;
        const part = timing.parts.find((p) => sec >= p.start_sec && sec < p.start_sec + p.duration_sec);
        if (!part || !Number.isFinite(part.stream_offset_sec)) return null;
        return part.stream_offset_sec + (sec - part.start_sec);
    }
    if (timing && timing.required) {
        if (!Array.isArray(timing.parts) || !timing.parts.length) return null;
        const own = timing.parts.find((p) => p.vod_id === Number(cur && cur.vod_id));
        if (!own || !Number.isFinite(own.stream_offset_sec)) return null;
        return own.stream_offset_sec + sec;
    }
    return sec;
}

const DEADLINE_MS = 5000;
const MEDIA_CONCURRENCY = 12;
const MAX_MEDIA_READS = 60;
function mediaReader(media) {
    const deadlineAt = Date.now() + DEADLINE_MS;
    const controller = new AbortController();
    const deadlineTimer = setTimeout(() => controller.abort(), DEADLINE_MS);
    const cache = new Map();
    const queue = [];
    let active = 0, reads = 0;
    const next = () => { while (active < MEDIA_CONCURRENCY && queue.length) { active++; const job = queue.shift(); job(); } };
    const slot = (key, fn) => {
        if (cache.has(key)) return cache.get(key);
        const promise = new Promise((resolve) => {
            const run = async () => {
                if (controller.signal.aborted || Date.now() >= deadlineAt || reads >= MAX_MEDIA_READS) { active--; resolve(null); next(); return; }
                reads++;
                const left = Math.max(1, deadlineAt - Date.now());
                let stopTimer;
                let onAbort;
                try {
                    const stopped = new Promise((ok) => {
                        onAbort = () => ok(null);
                        controller.signal.addEventListener('abort', onAbort, { once: true });
                        stopTimer = setTimeout(() => { controller.abort(); ok(null); }, left);
                    });
                    const opts = { headers: { 'x-ov-fresh-read': '1' }, signal: controller.signal, timeoutMs: left };
                    const out = await Promise.race([Promise.resolve().then(() => fn(opts)).catch(() => null), stopped]);
                    resolve(out == null ? null : out);
                } finally {
                    clearTimeout(stopTimer);
                    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
                    active--;
                    next();
                }
            };
            if (active < MEDIA_CONCURRENCY) { active++; run(); } else queue.push(run);
        });
        cache.set(key, promise);
        return promise;
    };
    const rowsOf = (value, key) => (Array.isArray(value) ? value : (value && Array.isArray(value[key]) ? value[key] : []));
    return {
        clips: (streamId) => slot(`clips:${streamId}`, (opts) => (typeof media.listClips === 'function'
            ? media.listClips({ stream_id: streamId, limit: 500, order: 'oldest', status: 'ready' }, opts) : null)),
        vods: (streamId) => slot(`vods:${streamId}`, (opts) => (typeof media.listVods === 'function'
            ? media.listVods({ stream_id: streamId, include_parts: 1, limit: 500, order: 'oldest' }, opts) : null)),
        recording: (streamId) => slot(`recording:${streamId}`, (opts) => (typeof media.getRecording === 'function'
            ? media.getRecording(`stream:${streamId}`, opts) : null)),
        rowsOf,
        close: () => clearTimeout(deadlineTimer),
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
        const owner = reader.userId != null && reader.userId === Number(user.id);
        const recaps = [];
        const rowJobs = (rows || []).map(async (row) => {
            let parsed = null; try { parsed = JSON.parse(row.json); } catch { parsed = null; }
            if (!parsed) return null;
            const streamId = Number(row.stream_id);
            if (!Number.isSafeInteger(streamId) || streamId <= 0) return null;
            const eff = await visibility.effective(streamId);
            if (!eff || eff.vod !== 'public' || !(eff.audience === 'public' || owner)) return null;
            const [rawClips, rawVods] = await Promise.all([readerMedia.clips(streamId), readerMedia.vods(streamId)]);
            const clipRows = readerMedia.rowsOf(rawClips, 'clips');
            const vodRows = readerMedia.rowsOf(rawVods, 'vods');
            const clipMap = new Map();
            for (const c of clipRows) if (c && c.id != null) clipMap.set(Number(c.id), c);
            const vodMap = new Map();
            for (const v of vodRows) if (v && v.id != null) vodMap.set(Number(v.id), v);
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
            for (const id of reportVodIds) {
                const vod = vodMap.get(Number(id));
                if (!publicVod(vod) || !linkedToStream(vod, streamId)) return null;
            }
            const storedClips = (Array.isArray(parsed.clips) ? parsed.clips : []).filter((c) => c && c.id != null && !(c.is_public === false || c.is_public === 0 || c.visibility === 'private'));
            const curClips = storedClips.map((c) => clipMap.get(Number(c.id)) || null);
            const needsRecording = curClips.some((cur) => cur && (cur.recording_id || cur.time_base === 'recording'))
                || vodRows.some((v) => v && v.recording && Number(v.recording.parts) > 1);
            let timing = { required: needsRecording, parts: null, id: null };
            if (needsRecording) {
                const recording = await readerMedia.recording(streamId);
                const rec = await recordingPartsFor(recording, streamId, vodMap);
                if (rec) timing = { required: true, parts: rec.parts, id: rec.id };
            }
            const out = [];
            for (let i = 0; i < storedClips.length; i++) {
                const stored = storedClips[i], cur = curClips[i];
                if (!cur || !publicClip(cur) || !linkedToStream(cur, streamId)) continue;
                const vod = vodMap.get(Number(cur.vod_id));
                if (!publicVod(vod) || !linkedToStream(vod, streamId)) continue;
                const startSec = streamStartSec(cur, stored, timing);
                if (startSec == null || !Number.isFinite(startSec) || startSec < 0) continue;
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
                    start_time: startSec,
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
        try {
            for (const r of await Promise.all(rowJobs)) if (r) recaps.push(r);
        } finally { readerMedia.close(); }
        const reel = dailyReel.buildDailyReel(recaps, bounds.day);
        res.set('Cache-Control', 'private, no-store');
        return res.json({ day: bounds.day, username: user.username, ...(verified ? { subject_id: verified } : {}), reel });
    } catch (err) {
        console.error('[Recap daily] ', err.message);
        return res.status(500).json({ error: 'Failed to build the daily recap reel' });
    }
}

// How long a list of reports waits on OpenVibe.Media before it leaves out what is not answered (as the home digest does).
const LIST_BUDGET_MS = 900;
router.get('/channel/by-subject/:subject_id', optionalAuth, channelRecap);
router.get('/channel/:username', optionalAuth, channelRecap);
async function channelRecap(req, res) {
    // Express 4 does not answer a rejected handler: a failed read must answer here, not leave the request open.
    try { return await channelRecapNow(req, res); } catch (err) {
        console.error('[Recap] channel list:', err.message);
        res.set('Cache-Control', 'private, no-store');
        return res.status(500).json({ error: 'Failed to load the reports' });
    }
}
async function channelRecapNow(req, res) {
    const subject = req.params.subject_id;
    const strict = Boolean(subject) || process.env.LIVE_NETWORK_HANDLES === '1';
    if (strict) res.set('Cache-Control', 'private, no-store');
    const { user } = await channelUserFor(req);
    if (!user) return res.status(404).json({ error: 'Channel not found' });
    const reader = await readerOf(req);
    // A list shows the streamer all of their reports, anybody else only what strangers may see (recap.shownToEveryone).
    const own = reader.userId != null && reader.userId === Number(user.id);
    // 1 to 12: a negative limit reached the database as LIMIT -8 and the request was never answered.
    const limit = Math.max(1, Math.min(12, parseInt(req.query.limit || '6', 10) || 6));
    // Each report a stranger sees is checked with OpenVibe.Media (up to 5 s a page): a report not answered within
    // LIST_BUDGET_MS is left out this time, and the shorter list is kept by no shared cache.
    // The headlines wait on Media's clip lists in the same budget (listRecaps): one not answered is shown without them.
    let headlinesCut = false;
    const headlineOpts = { budgetMs: LIST_BUDGET_MS, onLate: () => { headlinesCut = true; } };
    const { rows: kept, complete: allShown } = own ? { rows: await recap.listRecaps(user.id, limit, headlineOpts), complete: true }
        : await recap.everyoneOnlyWithin(await recap.listRecaps(user.id, recap.lookAt(limit), headlineOpts), limit, { budgetMs: LIST_BUDGET_MS });
    // Their pictures as Media names them now, never the stored names; a list whose pictures Media did not give is not kept.
    let complete = allShown && !headlinesCut;
    const pictured = await recap.listPicturesNow(kept, { own, budgetMs: LIST_BUDGET_MS, onLate: () => { complete = false; } });
    const verified = await require('../auth/identity-sync').subjectOf(user.id);
    if (subject && verified !== subject) return res.status(404).json({ error: 'Channel not found' });
    // After the last wait: only reports still stored as they were read. One whose AI words were removed while Media was
    // asked is left out this time, and the list is not kept (recap.storedNow; 2026-12-31 review of 16c8ca15).
    const shown = await recap.storedNow(pictured, { onChanged: () => { complete = false; } });
    res.set('Cache-Control', strict || reader.userId || !complete ? 'private, no-store' : 'public, max-age=60');
    res.json({ recaps: shown, ...(verified ? { subject_id: verified, username: user.username } : {}) });
}

router.get('/:streamId', optionalAuth, async (req, res) => {
    try {
        if (!/^\d+$/.test(String(req.params.streamId))) return res.status(404).json({ error: 'Not found' });
        const id = parseInt(req.params.streamId, 10);
        const stream = await db.getStreamById(id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        // One report per broadcast: an earlier resumed part answers the terminal part's report and its audience.
        const reportId = await recap.terminalStreamId(id);
        const reportStream = reportId === id ? stream : await db.getStreamById(reportId);
        if (!reportStream) return res.status(404).json({ error: 'Stream not found' });
        if (reportStream.is_live) return res.status(409).json({ error: 'Still live — the report comes after the stream ends', live: true });
        const reader = await readerOf(req);
        const gate = await mayRead(reportId, reportStream.user_id, reader);
        if (!gate.ok) return res.status(404).json({ error: 'No report for this stream' });
        // Live's own record says Everyone, but a part's recording may be private or gone by now (hidden-streams.js):
        // then the stranger is told nothing. Link and people readers were let in by the share gate above. Only a report
        // everybody may read is cached publicly: the streamer's own copy of a hidden one must never reach a shared cache.
        const owner = reader.userId != null && reader.userId === Number(reportStream.user_id);
        const everyone = gate.eff.audience === 'public' && await recap.shownToEveryone(reportId, { exact: true });
        if (!owner && gate.eff.audience === 'public' && !everyone) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
        // Link holders and named people were let in by Live's record; Media may have made a recording stricter since.
        if (!owner && gate.eff.audience !== 'public' && !await recap.notStricterAtMedia(reportId, gate.eff.audience)) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
        // The report is served as it is stored after the waits below (Media's clip lists, the picture, "more"): one that
        // changed meanwhile (the AI's words removed by dropAiWriteup, a rebuild, an erase) is made again from its new
        // version, and one still changing after a few tries is not served this time (2026-12-31 review of 16c8ca15).
        for (let attempt = 0; attempt < recap.SETTLE_TRIES; attempt++) {
            let stored = await recap.storedRecap(reportId);
            if (!stored) {
                const dur = await recap.broadcastDuration(reportId);
                if (dur && dur < recap.MIN_DURATION_SEC) return res.status(404).json({ error: 'Too short for a report', min_seconds: recap.MIN_DURATION_SEC });
                // Built on first view, then read back as stored: a removal or an erase right after the build is seen.
                if (!await recap.buildRecap(reportId)) return res.status(404).json({ error: 'No report for this stream' });
                stored = await recap.storedRecap(reportId);
            }
            if (!stored) return res.status(404).json({ error: 'No report for this stream' });
            let r = stored.report;
            // The broadcast resumed while this was read: the report found is not the one the gate above decided on.
            if (!owner && Number(r.stream && r.stream.id) !== reportId) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
            // Asked again right before it is sent: a report built on first view takes a while, and the episode, its
            // recording or its agent stream may have been made stricter meanwhile. Stricter now than the gate above: nothing.
            let finalEff = gate.eff;
            if (!owner) {
                const again = await mayRead(reportId, reportStream.user_id, reader);
                if (!again.ok || visibility.stricter(again.eff.audience, gate.eff.audience) !== gate.eff.audience) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
                finalEff = again.eff;
            }
            // The clips as Media lists them now: one deleted or made private, link-only or people-only since is not shown,
            // and the write-up does not name it either.
            r = await recap.withClipsNow(r);
            // And the recording's picture as Media names it now: made private, it has new names and the stored one is blank.
            const picture = await recap.vodPictureAt(r, { audience: owner ? null : gate.eff.audience });
            r = picture.report;
            // "More": the same check as the channel's list, in the same time budget; a cut one is not cached publicly.
            let complete = true;
            const cut = () => { complete = false; };
            const { rows: others, complete: allShown } = await recap.everyoneOnlyWithin((await recap.listRecaps(r.streamer.id, recap.lookAt(6), { budgetMs: LIST_BUDGET_MS, onLate: cut })).filter((y) => y.stream_id !== reportId), 6, { budgetMs: LIST_BUDGET_MS });
            if (!allShown) cut();
            const pictured = await recap.listPicturesNow(others, { budgetMs: LIST_BUDGET_MS, onLate: cut });
            // Last, in one read with no wait after it (recap.settledNow): the report and every "more" row still stored as
            // they were read. The report changed during the waits: made again from the new version. A "more" row changed
            // (its AI words removed while the report was checked): left out, and the reply is not cached publicly
            // (review of ed7db062: the rows were checked before the report, and the wait between them served a removed one).
            const settled = await recap.settledNow(stored, pictured, { onChanged: cut });
            if (!settled.unchanged) continue;
            const more = settled.rows;
            // `everyone` was decided before the report was built and its picture read: a shared cache keeps the reply only when
            // Media's answer for the picture just sent says Everyone too. The streamer gets the picture at whatever audience the
            // recording has, and one made private meanwhile has a signed private name that no stranger's cache may hold.
            const pictureShared = !r.vod || picture.audience === 'public';
            // Who may see this report, as this read decided it (the episode page answers the same): the report page
            // shows its owner who sees it and the Share sheet that changes it, and every other reader's copy-carrying
            // page (Report's /after-show among them) can say the same of the answer it re-reads here. The owner's
            // first read registers the episode's share row with the audience it already has, as the episode page
            // does, so the sheet has a row to change even when the stream was never written up as an episode.
            const eff = owner ? await visibility.effective(reportId) : finalEff;
            if (owner) {
                const own = await visibility.ownAudience(reportId);
                if (own) {
                    let subject = reader.subject;
                    if (!subject) { try { subject = await require('../auth/identity-sync').subjectOf(reportStream.user_id); } catch { subject = null; } }
                    if (subject) await sharing.register(reportId, subject, own);
                }
            }
            // The streamer's answer is theirs alone (mine, the registered row, their Share sheet): never kept by any cache,
            // or a browser that holds it shows the old audience after the sheet changes it (review of a1b7ec59, C1).
            res.set('Cache-Control', everyone && complete && pictureShared && !owner ? 'public, max-age=120' : 'private, no-store');
            return res.json({ recap: r, more, mine: owner, audience: eff.audience,
                audience_chip: eff.audience === 'public' ? null : visibility.label(eff.audience, eff.member_count),
                following_vod: !!eff.following_vod, following_vod_label: eff.following_vod ? visibility.mediaWord(eff.vod) : null });
        }
        res.set('Cache-Control', 'no-store');
        return res.status(503).json({ error: 'The report is being changed just now: try again in a moment' });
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
        const r = await recap.buildRecap(await recap.terminalStreamId(id));
        if (!r) return res.status(409).json({ error: 'Stream is live or has no data yet' });
        res.json({ recap: r });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
