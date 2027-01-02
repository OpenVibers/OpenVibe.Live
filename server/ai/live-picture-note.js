'use strict';
/**
 * The streamer's private note (12-30, the second half of server/ai/live-picture-check.js): Vision sorted a preview
 * picture of their public stream as fine but showing nudity, and the stream has no 18+ mark. The owner of the stream,
 * and nobody else, sees "Your stream may need the 18+ mark" at the top of the dashboard, where the help notices are
 * (public/js/live-picture-note.js), with two presses: one sets the 18+ mark on this stream (and its slot, where 18+ is one setting with the label), one
 * says it is fine, which staff see beside Vision's review (GET /api/admin/live-pictures/notes). Once per stream; nothing
 * is hidden or changed until the owner presses, and nothing here is ever shown to viewers or in an overlay.
 *
 *   GET  /api/live-pictures/note             → { on, notes: [{ stream_id, title }] }: the caller's own live streams with an
 *                                              open note; on: false while live_picture_check is not 'on' (the page stops asking)
 *   POST /api/live-pictures/note/:streamId   { answer: 'mark' | 'fine' } → { answer }; 404 unless it is the caller's
 *                                              stream, 409 when there is no open note on it (answered already, or none)
 */
const express = require('express');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');

/** Vision said fine-with-nudity on stream `streamId` without 18+: open its note, once per stream. */
async function open(streamId, reviewId) {
    await db.run(`UPDATE streams SET picture_note = 'open', picture_note_review = ?, picture_note_at = ov_now()
        WHERE id = ? AND picture_note IS NULL AND COALESCE(is_nsfw, 0) = 0`, [reviewId ? String(reviewId).slice(0, 100) : null, streamId]);
}

/**
 * The owner pressed: 'mark' sets 18+ on the stream and its slot, 'fine' only records the answer. → false: no open note.
 * One step: the answer, the stream's mark and the slot's are one transaction, so a slot write that fails leaves the
 * note open and nothing marked, and the owner can simply press again.
 */
async function answer(streamId, userId, choice) {
    return db.tx(async () => {
        const done = await db.run(`UPDATE streams SET picture_note = ?, picture_note_at = ov_now()
            WHERE id = ? AND user_id = ? AND picture_note = 'open'`, [choice === 'mark' ? 'marked' : 'fine', streamId, userId]);
        if (!Number(done && (done.changes ?? done.rowCount))) return false;
        if (choice !== 'mark') return true;
        await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ? AND user_id = ?', [streamId, userId]);
        const s = await db.get('SELECT managed_stream_id FROM streams WHERE id = ?', [streamId]);
        const slot = s && s.managed_stream_id ? await db.getManagedStreamById(s.managed_stream_id) : null;
        if (slot && Number(slot.user_id) === Number(userId)) {
            // Mature and the 18+ label are one setting on a slot (streaming/routes.js adultAfter): both, or the chip says off.
            const labels = require('../labels');
            const now = labels.labelsOf(slot).labels;
            const content = labels.confirmed(slot.content_labels, now.includes('18+') ? now : [...now, '18+']);
            await db.updateManagedStream(slot.id, userId, { is_nsfw: 1, content_labels: content });
            await db.setLiveStreamsContentLabels(slot.id, content.labels);
        }
        return true;
    });
}

const router = express.Router();
router.use(requireAuth, (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

router.get('/note', async (req, res) => {
    try {
        if (await require('./live-picture-check').mode() !== 'on') return res.json({ on: false, notes: [] });
        const rows = await db.all(`SELECT id, title FROM streams WHERE user_id = ? AND picture_note = 'open' AND is_live = 1
            AND COALESCE(is_nsfw, 0) = 0 ORDER BY id DESC LIMIT 5`, [req.user.id]);
        res.json({ on: true, notes: rows.map((r) => ({ stream_id: Number(r.id), title: r.title || '' })) });
    } catch (err) {
        res.status(500).json({ error: 'Could not read your notes' });
    }
});

router.post('/note/:streamId', async (req, res) => {
    const id = Number(req.params.streamId);
    const choice = req.body && req.body.answer;
    if (!Number.isSafeInteger(id) || id < 1 || !['mark', 'fine'].includes(choice)) return res.status(400).json({ error: "answer must be 'mark' or 'fine'" });
    try {
        const s = await db.get('SELECT user_id FROM streams WHERE id = ?', [id]);
        if (!s || Number(s.user_id) !== Number(req.user.id)) return res.status(404).json({ error: 'Stream not found' });
        if (!await answer(id, req.user.id, choice)) return res.status(409).json({ error: 'This note is answered already' });
        res.json({ answer: choice });
    } catch (err) {
        console.warn(`[Live pictures] note on stream ${id}: ${err.message}`);
        res.status(500).json({ error: 'Could not save your answer' });
    }
});

/** Staff: the answers beside Vision's review of the picture, newest first. */
async function staffList(limit = 100) {
    const rows = await db.all(`SELECT s.id, u.username, s.picture_note, s.picture_note_review, s.picture_note_at
        FROM streams s LEFT JOIN users u ON u.id = s.user_id
        WHERE s.picture_note IS NOT NULL ORDER BY s.picture_note_at DESC, s.id DESC LIMIT ?`, [limit]);
    return rows.map((r) => ({
        stream_id: Number(r.id), username: r.username || null, answer: r.picture_note === 'open' ? null : r.picture_note,
        at: r.picture_note_at || null, review_id: r.picture_note_review || null,
        review_url: r.picture_note_review ? `https://openvibe.vision/review/${encodeURIComponent(r.picture_note_review)}` : null,
    }));
}

module.exports = { open, answer, staffList, router };
