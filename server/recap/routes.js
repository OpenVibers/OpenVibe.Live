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

router.get('/channel/by-subject/:subject_id', optionalAuth, channelRecap);
router.get('/channel/:username', optionalAuth, channelRecap);
async function channelRecap(req, res) {
    const handles = require('../auth/usernames');
    const subject = req.params.subject_id;
    const strict = Boolean(subject) || process.env.LIVE_NETWORK_HANDLES === '1';
    if (strict) res.set('Cache-Control', 'private, no-store');
    const user = subject ? await handles.bySubject(subject)
        : strict ? await handles.activeUser(req.params.username)
        : await db.get('SELECT id, username FROM users WHERE lower(username) = lower(?)', [String(req.params.username || '')]);
    if (!user) return res.status(404).json({ error: 'Channel not found' });
    const reader = await readerOf(req);
    // A list shows the streamer all of their reports, anybody else only what strangers may see (recap.shownToEveryone).
    const own = reader.userId != null && reader.userId === Number(user.id);
    const limit = Math.min(12, parseInt(req.query.limit || '6', 10) || 6);
    const shown = own ? await recap.listRecaps(user.id, limit) : await recap.everyoneOnly(await recap.listRecaps(user.id, recap.lookAt(limit)), limit);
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
        let r = await recap.getRecap(reportId);
        if (!r) {
            const dur = await recap.broadcastDuration(reportId);
            if (dur && dur < recap.MIN_DURATION_SEC) return res.status(404).json({ error: 'Too short for a report', min_seconds: recap.MIN_DURATION_SEC });
            r = await recap.buildRecap(reportId);
        }
        if (!r) return res.status(404).json({ error: 'No report for this stream' });
        // The broadcast resumed while this was read: the report found is not the one the gate above decided on.
        if (!owner && Number(r.stream && r.stream.id) !== reportId) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
        // Asked again right before it is sent: a report built on first view takes a while, and the episode, its
        // recording or its agent stream may have been made stricter meanwhile. Stricter now than the gate above: nothing.
        if (!owner) {
            const again = await mayRead(reportId, reportStream.user_id, reader);
            if (!again.ok || visibility.stricter(again.eff.audience, gate.eff.audience) !== gate.eff.audience) { res.set('Cache-Control', 'no-store'); return res.status(404).json({ error: 'No report for this stream' }); }
        }
        res.set('Cache-Control', everyone ? 'public, max-age=120' : 'private, no-store');
        const more = await recap.everyoneOnly((await recap.listRecaps(r.streamer.id, recap.lookAt(6))).filter((y) => y.stream_id !== reportId), 6);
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
        const r = await recap.buildRecap(await recap.terminalStreamId(id));
        if (!r) return res.status(409).json({ error: 'Stream is live or has no data yet' });
        res.json({ recap: r });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
