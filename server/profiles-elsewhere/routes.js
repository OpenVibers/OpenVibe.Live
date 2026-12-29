/**
 * Your page on other sites, for the slot's owner (server/profiles-elsewhere), mounted under /api/streams:
 *
 *   GET  /managed/:id/elsewhere/:site            → { site, fields, page: { name, description }, versions }
 *   PUT  /managed/:id/elsewhere/:site            { name?, description?, category? } → { changed, page }
 *   POST /managed/:id/elsewhere/:site/take-back  { field } → { changed, page }
 *
 * :site is robotstreamer, twitch, youtube or kick. A refusal answers { error, problems | refused, retry_after } with
 * 400 (our check), 403 (not your slot; or needs_scope and relink_url: the link lacks that field's permission), 409,
 * 422 (the site refused it), 429 (one save a minute) or 502. With LIVE_PAGES_ELSEWHERE off (the default) they answer
 * 404 as if they did not exist; the title mirrors (RobotStreamer, and keep_title on a destination) work either way.
 */
'use strict';

const express = require('express');
const { requireAuth } = require('../auth/auth');
const pages = require('./index');

const router = express.Router();
const on = (req, res, next) => (process.env.LIVE_PAGES_ELSEWHERE === '1' ? next() : res.status(404).json({ error: 'Not found' }));

function answer(req, res, work) {
    res.set('Cache-Control', 'no-store');
    work.then((out) => res.json(out), (err) => {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (status === 500) console.warn('[PagesElsewhere]', err?.message);
        res.status(status).json({
            error: status === 500 ? 'Could not reach that site.' : err.message,
            ...(err.problems ? { problems: err.problems } : {}),
            ...(err.refused ? { refused: err.refused } : {}),
            ...(err.retryAfter ? { retry_after: err.retryAfter } : {}),
            // A field that needs one more permission: the link again that asks for it (server/streaming/restream-routes.js).
            ...(err.needsScope ? { needs_scope: err.needsScope, relink_url: `/api/restream/oauth/${req.params.site}/start?managed_stream_id=${encodeURIComponent(req.params.id)}&scope=${encodeURIComponent(err.needsScope)}` } : {}),
        });
    });
}

const who = (req) => ({ site: req.params.site, userId: req.user.id, slotId: req.params.id });

router.get('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => answer(req, res, pages.read(who(req))));

router.put('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const changes = {};
    for (const k of ['name', 'description', 'category']) if (Object.hasOwn(body, k)) changes[k] = body[k];
    if (!Object.keys(changes).length) return res.status(400).json({ error: 'Send name, description or category.' });
    answer(req, res, pages.save({ ...who(req), changes }));
});

router.post('/managed/:id/elsewhere/:site/take-back', on, requireAuth, (req, res) => {
    answer(req, res, pages.takeBack({ ...who(req), field: String(req.body?.field || '') }));
});

module.exports = router;
