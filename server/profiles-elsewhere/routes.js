/**
 * Your page on other sites, for the slot's owner (server/profiles-elsewhere), mounted under /api/streams:
 *
 *   GET  /managed/:id/elsewhere/:site            → { site, fields, page: { name, description, panels }, versions }
 *   PUT  /managed/:id/elsewhere/:site            { name?, description?, panels? } → { changed, page }
 *        panels: [{ label, from?, buttons: [{ label, command, price, style: { bg, text }, from? }] }]: `from` names the
 *        row (its index) or button ([row, button]) it came from in the GET, whose other fields (sound …) it keeps
 *   POST /managed/:id/elsewhere/:site/take-back  { field } → { changed, page }
 *   POST /managed/:id/elsewhere/:site/check      { field, value } → { problems }: the site's rules as you type (no call there)
 *   GET  /managed/:id/elsewhere/robotstreamer/presses → { on, cooldown, commands: { <command>: { label, does, sound?, say? } } }
 *   PUT  /managed/:id/elsewhere/robotstreamer/presses   the same → the same, or { error, problems } (400): what a press does
 *
 * A refusal answers { error, problems | refused, retry_after } with 400 (our check), 403 (not your slot), 409,
 * 422 (the site refused it), 429 (one save a minute) or 502. With LIVE_PAGES_ELSEWHERE off (the default) they
 * answer 404 as if they did not exist; the title mirror to RobotStreamer works either way.
 */
'use strict';

const express = require('express');
const { requireAuth } = require('../auth/auth');
const pages = require('./index');

const router = express.Router();
const on = (req, res, next) => (process.env.LIVE_PAGES_ELSEWHERE === '1' ? next() : res.status(404).json({ error: 'Not found' }));

function answer(res, work) {
    res.set('Cache-Control', 'no-store');
    work.then((out) => res.json(out), (err) => {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (status === 500) console.warn('[PagesElsewhere]', err?.message);
        res.status(status).json({
            error: status === 500 ? 'Could not reach that site.' : err.message,
            ...(err.problems ? { problems: err.problems } : {}),
            ...(err.refused ? { refused: err.refused } : {}),
            ...(err.retryAfter ? { retry_after: err.retryAfter } : {}),
        });
    });
}

const who = (req) => ({ site: req.params.site, userId: req.user.id, slotId: req.params.id });

// What a press on a RobotStreamer button does on the stream (server/integrations/rs-presses.js).
const presses = require('../integrations/rs-presses');
router.get('/managed/:id/elsewhere/robotstreamer/presses', on, requireAuth, (req, res) => answer(res, presses.read(req.user.id, req.params.id)));
router.put('/managed/:id/elsewhere/robotstreamer/presses', on, requireAuth, (req, res) => answer(res, presses.save(req.user.id, req.params.id, req.body)));

router.get('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => answer(res, pages.read(who(req))));

router.put('/managed/:id/elsewhere/:site', on, requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const changes = {};
    for (const k of ['name', 'description', 'panels']) if (Object.hasOwn(body, k)) changes[k] = body[k];
    if (!Object.keys(changes).length) return res.status(400).json({ error: 'Send name, description or panels.' });
    answer(res, pages.save({ ...who(req), changes }));
});

router.post('/managed/:id/elsewhere/:site/take-back', on, requireAuth, (req, res) => {
    answer(res, pages.takeBack({ ...who(req), field: String(req.body?.field || '') }));
});

router.post('/managed/:id/elsewhere/:site/check', on, requireAuth, (req, res) => {
    answer(res, (async () => pages.check({ site: req.params.site, field: String(req.body?.field || ''), value: req.body?.value }))());
});

module.exports = router;
